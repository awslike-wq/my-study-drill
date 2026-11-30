const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';

// 허용된 Origin만 명시 (경로 없는 도메인 + 로컬 테스트 주소)
const ALLOWED_ORIGINS = new Set([
  'https://awslike-wq.github.io',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
]);

const MASTERY_PATTERN = /^\d+\|\d{4}-\d{2}-\d{2}$/;
const UUID_PATTERN =
  /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function normalizeId(value) {
  return String(value || '').replace(/-/g, '').toLowerCase();
}

function buildCorsHeaders(origin) {
  const headers = {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...buildCorsHeaders(origin),
    },
  });
}

function notionHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json',
  };
}

function readPlainText(prop) {
  if (!prop) return '';
  if (Array.isArray(prop.title)) {
    return prop.title.map((t) => t.plain_text || '').join('').trim();
  }
  if (Array.isArray(prop.rich_text)) {
    return prop.rich_text.map((t) => t.plain_text || '').join('').trim();
  }
  if (prop.select && typeof prop.select.name === 'string') {
    return prop.select.name.trim();
  }
  return '';
}

function mapPageToItem(page) {
  const props = page?.properties || {};
  return {
    id: page.id,
    term: readPlainText(props['표현 / 개념']),
    unit: readPlainText(props['단원']) || '미분류',
    meaning: readPlainText(props['핵심 뜻']),
    example: readPlainText(props['예문']),
    note: readPlainText(props['뉘앙스']),
    mastery: readPlainText(props['숙련도']),
    source: readPlainText(props['출처']),
  };
}

async function handleGetItems(env, origin) {
  const items = [];
  let startCursor = undefined;
  let pageLoops = 0;

  while (pageLoops < 10) {
    pageLoops += 1;
    const payload = startCursor ? { start_cursor: startCursor, page_size: 100 } : { page_size: 100 };

    const res = await fetch(`${NOTION_API_BASE}/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      headers: notionHeaders(env.NOTION_TOKEN),
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      return jsonResponse({ error: 'Failed to load items from upstream' }, 502, origin);
    }

    const data = await res.json();
    const results = Array.isArray(data.results) ? data.results : [];
    for (const page of results) {
      const item = mapPageToItem(page);
      if (item.term) {
        items.push(item);
      }
    }

    if (!data.has_more || !data.next_cursor) break;
    startCursor = data.next_cursor;
  }

  return jsonResponse({ items }, 200, origin);
}

async function handlePatchItem(request, pageId, env, origin) {
  if (!UUID_PATTERN.test(pageId)) {
    return jsonResponse({ error: 'Invalid item id' }, 400, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400, origin);
  }

  // 쓰기 최소화: 숙련도(mastery) 필드 1개와 지정 형식만 허용
  const mastery = typeof body?.mastery === 'string' ? body.mastery.trim() : '';
  if (!MASTERY_PATTERN.test(mastery)) {
    return jsonResponse({ error: 'Invalid mastery format' }, 400, origin);
  }

  // PATCH 전 대상 페이지의 parent.database_id 일치 여부 검증 (하이픈 제거 비교)
  const checkRes = await fetch(`${NOTION_API_BASE}/pages/${pageId}`, {
    method: 'GET',
    headers: notionHeaders(env.NOTION_TOKEN),
  });

  if (checkRes.status === 404) {
    return jsonResponse({ error: 'Item not found' }, 404, origin);
  }
  if (!checkRes.ok) {
    return jsonResponse({ error: 'Failed to verify item ownership' }, 502, origin);
  }

  const pageData = await checkRes.json();
  const parentDbId = normalizeId(pageData?.parent?.database_id);
  const expectedDbId = normalizeId(env.NOTION_DATABASE_ID);

  if (!parentDbId || parentDbId !== expectedDbId) {
    return jsonResponse({ error: 'Forbidden' }, 403, origin);
  }

  // 숙련도 속성 1개만 부분 수정
  const patchRes = await fetch(`${NOTION_API_BASE}/pages/${pageId}`, {
    method: 'PATCH',
    headers: notionHeaders(env.NOTION_TOKEN),
    body: JSON.stringify({
      properties: {
        숙련도: {
          rich_text: [
            {
              type: 'text',
              text: { content: mastery },
            },
          ],
        },
      },
    }),
  });

  if (!patchRes.ok) {
    return jsonResponse({ error: 'Failed to update mastery' }, 502, origin);
  }

  return jsonResponse({ ok: true, id: pageId, mastery }, 200, origin);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    // 허용되지 않은 Origin 차단
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return jsonResponse({ error: 'Origin not allowed' }, 403, null);
    }

    // 허용된 메서드 외 차단
    if (!['GET', 'PATCH', 'OPTIONS'].includes(method)) {
      return jsonResponse({ error: 'Method not allowed' }, 405, origin);
    }

    // 경로 매칭: /items 또는 /items/:pageId 만 허용
    const isItemsRoot = pathname === '/items';
    const itemMatch = pathname.match(/^\/items\/([^/]+)$/);

    if (!isItemsRoot && !itemMatch) {
      return jsonResponse({ error: 'Not found' }, 404, origin);
    }

    // CORS Preflight 처리
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(origin),
      });
    }

    // 서버 비밀값 누락 방지 (민감 정보 노출 없이 500 반환)
    if (!env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) {
      return jsonResponse({ error: 'Service misconfigured' }, 500, origin);
    }

    try {
      if (method === 'GET' && isItemsRoot) {
        return await handleGetItems(env, origin);
      }

      if (method === 'PATCH' && itemMatch) {
        return await handlePatchItem(request, decodeURIComponent(itemMatch[1]), env, origin);
      }

      return jsonResponse({ error: 'Method not allowed' }, 405, origin);
    } catch {
      return jsonResponse({ error: 'Internal server error' }, 500, origin);
    }
  },
};
