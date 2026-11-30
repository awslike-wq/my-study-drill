(() => {
  'use strict';

  // 4단계 Cloudflare Worker 연동 주소 (장애 시 seed.json 로컬 자동 폴백)
  const API_BASE_URL = 'https://my-study-drill-api.awslike.workers.dev';

  const STORAGE_KEY_MASTERY = 'my-study-drill:mastery:v1';
  const STORAGE_KEY_TTS_RATE = 'my-study-drill:tts-rate:v1';
  const MAX_MASTERY = 5;
  const UNIT_ALL = '전체';

  const state = {
    allItems: [],
    units: [],
    selectedUnit: UNIT_ALL,
    mode: 'cloze', // 'cloze' | 'flashcard'
    deck: [],
    currentIndex: 0,
    currentChoices: [],
    answered: false,
    flashFlipped: false,
    ttsRate: 1.0,
    dataSource: 'local', // 'local' | 'live' | 'fallback'
    localMasteryMap: {},
    voicesLoaded: false,
    enUsVoice: null,
  };

  const els = {
    dataSourceBadge: document.getElementById('data-source-badge'),
    modeCloze: document.getElementById('mode-cloze'),
    modeFlashcard: document.getElementById('mode-flashcard'),
    unitChips: document.getElementById('unit-chips'),
    unitProgressText: document.getElementById('unit-progress-text'),
    unitProgressFill: document.getElementById('unit-progress-fill'),
    unitProgressBarWrap: document.getElementById('unit-progress-bar-wrap'),
    statusBanner: document.getElementById('status-banner'),
    cardUnit: document.getElementById('card-unit'),
    cardCounter: document.getElementById('card-counter'),
    itemMasteryText: document.getElementById('item-mastery-text'),
    itemMasteryDots: document.getElementById('item-mastery-dots'),
    clozeView: document.getElementById('cloze-view'),
    clozeSentence: document.getElementById('cloze-sentence'),
    choicesList: document.getElementById('choices-list'),
    clozeFeedback: document.getElementById('cloze-feedback'),
    feedbackStatus: document.getElementById('feedback-status'),
    clozeMeaning: document.getElementById('cloze-meaning'),
    clozeNote: document.getElementById('cloze-note'),
    clozeSource: document.getElementById('cloze-source'),
    flashcardView: document.getElementById('flashcard-view'),
    flashcardSurface: document.getElementById('flashcard-surface'),
    flashTerm: document.getElementById('flash-term'),
    flashExample: document.getElementById('flash-example'),
    flashcardBack: document.getElementById('flashcard-back'),
    flashMeaning: document.getElementById('flash-meaning'),
    flashNote: document.getElementById('flash-note'),
    flashSource: document.getElementById('flash-source'),
    flashcardHint: document.getElementById('flashcard-hint'),
    ttsPlayBtn: document.getElementById('tts-play-btn'),
    ttsRateBtn: document.getElementById('tts-rate-btn'),
    ttsNotice: document.getElementById('tts-notice'),
    actionRevealBtn: document.getElementById('action-reveal-btn'),
    nextBtn: document.getElementById('next-btn'),
    lastStudiedMeta: document.getElementById('last-studied-meta'),
  };

  // --- KST Date & Mastery Helpers (toISOString().slice 사용 금지) ---
  function getKstDateString() {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(new Date());
    const year = parts.find((p) => p.type === 'year')?.value || '1970';
    const month = parts.find((p) => p.type === 'month')?.value || '01';
    const day = parts.find((p) => p.type === 'day')?.value || '01';
    return `${year}-${month}-${day}`;
  }

  function parseMastery(raw) {
    if (typeof raw !== 'string') return { count: 0, date: '' };
    const match = raw.trim().match(/^(\d+)\|(\d{4}-\d{2}-\d{2})$/);
    if (!match) return { count: 0, date: '' };
    const count = Math.max(0, Math.min(MAX_MASTERY, parseInt(match[1], 10)));
    return { count, date: match[2] };
  }

  function formatMastery(count, dateStr) {
    const safeCount = Math.max(0, Math.min(MAX_MASTERY, count));
    return `${safeCount}|${dateStr}`;
  }

  function loadLocalMastery() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_MASTERY);
      state.localMasteryMap = saved ? JSON.parse(saved) : {};
    } catch {
      state.localMasteryMap = {};
    }
  }

  function saveLocalMastery() {
    try {
      localStorage.setItem(STORAGE_KEY_MASTERY, JSON.stringify(state.localMasteryMap));
    } catch {
      // ignore storage quota errors
    }
  }

  function loadTtsRate() {
    try {
      const saved = parseFloat(localStorage.getItem(STORAGE_KEY_TTS_RATE));
      if (saved === 0.85 || saved === 1.0) {
        state.ttsRate = saved;
      }
    } catch {
      state.ttsRate = 1.0;
    }
    updateTtsRateButton();
  }

  function updateTtsRateButton() {
    els.ttsRateBtn.textContent = `${state.ttsRate.toFixed(state.ttsRate === 1 ? 1 : 2)}x`;
  }

  // --- Utilities ---
  function shuffle(array) {
    const copy = [...array];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function normalizeItems(rawList, mergeLocal) {
    if (!Array.isArray(rawList)) return [];
    return rawList
      .filter((row) => row && typeof row.term === 'string' && row.term.trim().length > 0)
      .map((row, idx) => {
        const id = String(row.id || `item-${idx + 1}`);
        const rawMastery =
          mergeLocal && state.localMasteryMap[id]
            ? state.localMasteryMap[id]
            : typeof row.mastery === 'string'
              ? row.mastery
              : '';
        return {
          id,
          unit: (row.unit || '미분류').trim(),
          term: row.term.trim(),
          meaning: (row.meaning || '').trim(),
          example: (row.example || '').trim(),
          note: (row.note || '').trim(),
          mastery: rawMastery,
          source: (row.source || '').trim(),
        };
      });
  }

  function showBanner(message) {
    if (!message) {
      els.statusBanner.classList.add('hidden');
      els.statusBanner.textContent = '';
      return;
    }
    els.statusBanner.textContent = message;
    els.statusBanner.classList.remove('hidden');
  }

  function updateDataSourceBadge() {
    els.dataSourceBadge.classList.remove('is-live');
    if (state.dataSource === 'live') {
      els.dataSourceBadge.textContent = '노션 연동';
      els.dataSourceBadge.classList.add('is-live');
    } else if (state.dataSource === 'fallback') {
      els.dataSourceBadge.textContent = '로컬 폴백';
    } else {
      els.dataSourceBadge.textContent = '로컬 모드';
    }
  }

  // --- Data Loading ---
  async function loadData() {
    loadLocalMastery();
    loadTtsRate();

    if (API_BASE_URL) {
      try {
        const res = await fetch(`${API_BASE_URL.replace(/\/$/, '')}/items`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const items = Array.isArray(data) ? data : data.items;
        state.allItems = normalizeItems(items, false);
        state.dataSource = 'live';
        showBanner('');
      } catch {
        await loadSeedFallback('서버 연결에 실패해 로컬 seed.json 데이터로 자동 전환했습니다.');
      }
    } else {
      await loadSeedLocal();
    }

    updateDataSourceBadge();
    extractUnits();
    renderUnitChips();
    buildDeck();
    renderAll();
  }

  async function loadSeedLocal() {
    const res = await fetch('./seed.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('seed.json을 불러올 수 없습니다.');
    const data = await res.json();
    state.allItems = normalizeItems(data, true);
    state.dataSource = 'local';
  }

  async function loadSeedFallback(reason) {
    const res = await fetch('./seed.json', { cache: 'no-store' });
    const data = await res.json();
    state.allItems = normalizeItems(data, true);
    state.dataSource = 'fallback';
    showBanner(reason);
  }

  function extractUnits() {
    const seen = new Set();
    const list = [];
    for (const item of state.allItems) {
      if (!seen.has(item.unit)) {
        seen.add(item.unit);
        list.push(item.unit);
      }
    }
    state.units = [UNIT_ALL, ...list];
    if (!state.units.includes(state.selectedUnit)) {
      state.selectedUnit = UNIT_ALL;
    }
  }

  function getFilteredItems() {
    if (state.selectedUnit === UNIT_ALL) return state.allItems;
    return state.allItems.filter((item) => item.unit === state.selectedUnit);
  }

  function buildDeck() {
    const filtered = getFilteredItems();
    state.deck = shuffle(filtered);
    state.currentIndex = 0;
    state.answered = false;
    state.flashFlipped = false;
    prepareCurrentChoices();
  }

  function getCurrentItem() {
    return state.deck[state.currentIndex] || null;
  }

  // --- 3지선다 오답 생성 (같은 단원 우선 추출 + 무작위 셔플) ---
  function prepareCurrentChoices() {
    const item = getCurrentItem();
    if (!item) {
      state.currentChoices = [];
      return;
    }

    const answerKey = item.term.toLowerCase();
    const sameUnitPool = state.allItems.filter(
      (other) => other.unit === item.unit && other.term.toLowerCase() !== answerKey
    );
    const otherUnitPool = state.allItems.filter(
      (other) => other.unit !== item.unit && other.term.toLowerCase() !== answerKey
    );

    const distractors = [];
    const usedKeys = new Set([answerKey]);

    const pickFrom = (pool) => {
      for (const candidate of shuffle(pool)) {
        if (distractors.length >= 2) break;
        const key = candidate.term.toLowerCase();
        if (!usedKeys.has(key)) {
          usedKeys.add(key);
          distractors.push(candidate.term);
        }
      }
    };

    pickFrom(sameUnitPool);
    if (distractors.length < 2) {
      pickFrom(otherUnitPool);
    }

    state.currentChoices = shuffle([item.term, ...distractors]);
  }

  // --- Rendering ---
  function renderUnitChips() {
    els.unitChips.innerHTML = '';
    for (const unit of state.units) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `unit-chip${unit === state.selectedUnit ? ' is-active' : ''}`;
      btn.textContent = unit;
      btn.addEventListener('click', () => {
        if (state.selectedUnit === unit) return;
        state.selectedUnit = unit;
        renderUnitChips();
        buildDeck();
        renderAll();
      });
      els.unitChips.appendChild(btn);
    }
  }

  function renderUnitProgress() {
    const items = getFilteredItems();
    const totalItems = items.length;
    if (totalItems === 0) {
      els.unitProgressText.textContent = '0 / 0 숙달 · 0%';
      els.unitProgressFill.style.width = '0%';
      els.unitProgressBarWrap.setAttribute('aria-valuenow', '0');
      return;
    }

    let masteredCount = 0;
    let totalPoints = 0;
    for (const item of items) {
      const { count } = parseMastery(item.mastery);
      totalPoints += count;
      if (count >= MAX_MASTERY) masteredCount += 1;
    }

    const maxPoints = totalItems * MAX_MASTERY;
    const pct = Math.round((totalPoints / maxPoints) * 100);
    els.unitProgressText.textContent = `${masteredCount} / ${totalItems} 숙달 · ${pct}%`;
    els.unitProgressFill.style.width = `${pct}%`;
    els.unitProgressBarWrap.setAttribute('aria-valuenow', String(pct));
  }

  function renderItemMastery(item) {
    const { count, date } = parseMastery(item.mastery);
    els.itemMasteryText.textContent = `${count}/${MAX_MASTERY}`;
    els.itemMasteryDots.innerHTML = '';
    for (let i = 1; i <= MAX_MASTERY; i += 1) {
      const dot = document.createElement('span');
      dot.className = `mastery-dot${i <= count ? ' is-filled' : ''}`;
      els.itemMasteryDots.appendChild(dot);
    }
    els.lastStudiedMeta.textContent = date ? `최근 학습일 (KST): ${date}` : '아직 학습 기록이 없습니다.';
  }

  function renderClozeSentence(example, answerTerm, revealed) {
    els.clozeSentence.innerHTML = '';
    const match = example.match(/\[([^\]]+)\]/);
    if (!match) {
      els.clozeSentence.textContent = example;
      return;
    }

    const before = example.slice(0, match.index);
    const after = example.slice(match.index + match[0].length);
    const blankText = revealed ? answerTerm : '______';

    els.clozeSentence.appendChild(document.createTextNode(before));
    const blankSpan = document.createElement('span');
    blankSpan.className = `cloze-blank${revealed ? ' is-revealed' : ''}`;
    blankSpan.textContent = blankText;
    els.clozeSentence.appendChild(blankSpan);
    els.clozeSentence.appendChild(document.createTextNode(after));
  }

  function renderFlashExample(example) {
    els.flashExample.innerHTML = '';
    const match = example.match(/\[([^\]]+)\]/);
    if (!match) {
      els.flashExample.textContent = example;
      return;
    }
    const before = example.slice(0, match.index);
    const inner = match[1];
    const after = example.slice(match.index + match[0].length);

    els.flashExample.appendChild(document.createTextNode(before));
    const mark = document.createElement('mark');
    mark.textContent = inner;
    els.flashExample.appendChild(mark);
    els.flashExample.appendChild(document.createTextNode(after));
  }

  function renderCard() {
    const item = getCurrentItem();
    if (!item) {
      els.cardUnit.textContent = '-';
      els.cardCounter.textContent = '0 / 0';
      els.clozeSentence.textContent = '표시할 학습 항목이 없습니다.';
      els.choicesList.innerHTML = '';
      return;
    }

    els.cardUnit.textContent = item.unit;
    els.cardCounter.textContent = `${state.currentIndex + 1} / ${state.deck.length}`;
    renderItemMastery(item);
    els.ttsNotice.classList.add('hidden');

    if (state.mode === 'cloze') {
      els.clozeView.classList.remove('hidden');
      els.flashcardView.classList.add('hidden');
      els.actionRevealBtn.innerHTML = '정답 확인 <kbd>Space</kbd>';
      els.actionRevealBtn.disabled = state.answered;

      renderClozeSentence(item.example, item.term, state.answered);
      renderChoices(item);

      if (!state.answered) {
        els.clozeFeedback.classList.add('hidden');
      }
    } else {
      els.clozeView.classList.add('hidden');
      els.flashcardView.classList.remove('hidden');
      els.actionRevealBtn.disabled = false;
      els.actionRevealBtn.innerHTML = state.flashFlipped
        ? '앞면 보기 <kbd>Space</kbd>'
        : '뒷면 뒤집기 <kbd>Space</kbd>';

      els.flashTerm.textContent = item.term;
      renderFlashExample(item.example);
      els.flashMeaning.textContent = item.meaning;
      els.flashNote.textContent = item.note;
      els.flashSource.textContent = item.source ? `출처: ${item.source}` : '';

      if (state.flashFlipped) {
        els.flashcardBack.classList.remove('hidden');
        els.flashcardHint.textContent = '탭하거나 Space 키로 앞면으로 돌아가기';
      } else {
        els.flashcardBack.classList.add('hidden');
        els.flashcardHint.textContent = '탭하거나 Space 키로 뒷면 확인 (숙련도 미변경)';
      }
    }
  }

  function renderChoices(item) {
    els.choicesList.innerHTML = '';
    state.currentChoices.forEach((choiceText, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'choice-btn';
      btn.dataset.choice = choiceText;

      const idxSpan = document.createElement('span');
      idxSpan.className = 'choice-index';
      idxSpan.textContent = String(idx + 1);

      const labelSpan = document.createElement('span');
      labelSpan.textContent = choiceText;

      btn.appendChild(idxSpan);
      btn.appendChild(labelSpan);

      btn.addEventListener('click', () => handleChoiceSelect(choiceText));
      els.choicesList.appendChild(btn);
    });
  }

  function renderAll() {
    renderUnitProgress();
    renderCard();
  }

  // --- Quiz & Mastery Logic ---
  function handleChoiceSelect(selectedText) {
    if (state.mode !== 'cloze' || state.answered) return;
    const item = getCurrentItem();
    if (!item) return;

    state.answered = true;
    els.actionRevealBtn.disabled = true;

    const isCorrect = selectedText.trim().toLowerCase() === item.term.trim().toLowerCase();
    renderClozeSentence(item.example, item.term, true);
    markChoiceButtons(selectedText, item.term);
    showClozeFeedback(item, isCorrect ? 'correct' : 'wrong');
    updateMastery(item, isCorrect ? 1 : 0);
  }

  function revealClozeAnswer() {
    if (state.mode !== 'cloze' || state.answered) return;
    const item = getCurrentItem();
    if (!item) return;

    state.answered = true;
    els.actionRevealBtn.disabled = true;
    renderClozeSentence(item.example, item.term, true);
    markChoiceButtons(null, item.term);
    showClozeFeedback(item, 'reveal');
    updateMastery(item, 0);
  }

  function markChoiceButtons(selectedText, answerTerm) {
    const answerKey = answerTerm.trim().toLowerCase();
    const selectedKey = selectedText ? selectedText.trim().toLowerCase() : null;

    const buttons = els.choicesList.querySelectorAll('.choice-btn');
    buttons.forEach((btn) => {
      btn.disabled = true;
      const choiceKey = (btn.dataset.choice || '').trim().toLowerCase();
      if (choiceKey === answerKey) {
        btn.classList.add('is-correct');
      } else if (selectedKey && choiceKey === selectedKey) {
        btn.classList.add('is-wrong');
      } else {
        btn.classList.add('is-dimmed');
      }
    });
  }

  function showClozeFeedback(item, outcome) {
    els.feedbackStatus.className = 'feedback-status';
    if (outcome === 'correct') {
      els.feedbackStatus.textContent = '정답입니다! 숙련도가 +1 올랐습니다.';
      els.feedbackStatus.classList.add('is-correct');
    } else if (outcome === 'wrong') {
      els.feedbackStatus.textContent = `아쉽습니다. 정답은 "${item.term}"입니다. (숙련도 +0)`;
      els.feedbackStatus.classList.add('is-wrong');
    } else {
      els.feedbackStatus.textContent = `정답 확인: "${item.term}" (숙련도 +0)`;
      els.feedbackStatus.classList.add('is-neutral');
    }

    els.clozeMeaning.textContent = item.meaning;
    els.clozeNote.textContent = item.note;
    els.clozeSource.textContent = item.source ? `출처: ${item.source}` : '';
    els.clozeFeedback.classList.remove('hidden');
  }

  async function updateMastery(item, delta) {
    const parsed = parseMastery(item.mastery);
    const nextCount = Math.min(MAX_MASTERY, parsed.count + delta);
    const kstDate = getKstDateString();
    const nextMastery = formatMastery(nextCount, kstDate);

    item.mastery = nextMastery;
    state.localMasteryMap[item.id] = nextMastery;
    saveLocalMastery();

    renderItemMastery(item);
    renderUnitProgress();

    if (API_BASE_URL && state.dataSource === 'live') {
      try {
        const res = await fetch(
          `${API_BASE_URL.replace(/\/$/, '')}/items/${encodeURIComponent(item.id)}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mastery: nextMastery }),
          }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch {
        state.dataSource = 'fallback';
        updateDataSourceBadge();
        showBanner('노션 저장에 일시 실패해 로컬에 먼저 기록했습니다.');
      }
    }
  }

  function toggleFlashcard() {
    if (state.mode !== 'flashcard') return;
    state.flashFlipped = !state.flashFlipped;
    renderCard();
  }

  function goToNextCard() {
    if (state.deck.length === 0) return;
    if (window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }

    if (state.currentIndex + 1 < state.deck.length) {
      state.currentIndex += 1;
    } else {
      state.deck = shuffle(getFilteredItems());
      state.currentIndex = 0;
    }

    state.answered = false;
    state.flashFlipped = false;
    prepareCurrentChoices();
    renderCard();
  }

  function setMode(nextMode) {
    if (state.mode === nextMode) return;
    state.mode = nextMode;
    state.answered = false;
    state.flashFlipped = false;

    els.modeCloze.classList.toggle('is-active', nextMode === 'cloze');
    els.modeCloze.setAttribute('aria-selected', String(nextMode === 'cloze'));
    els.modeFlashcard.classList.toggle('is-active', nextMode === 'flashcard');
    els.modeFlashcard.setAttribute('aria-selected', String(nextMode === 'flashcard'));

    prepareCurrentChoices();
    renderCard();
  }

  // --- TTS (한·영 자동 분기) ---
  function initVoices() {
    if (!('speechSynthesis' in window)) return;
    const pickVoice = () => {
      const voices = window.speechSynthesis.getVoices() || [];
      if (voices.length > 0) {
        state.voicesLoaded = true;
        state.enUsVoice =
          voices.find((v) => v.lang && v.lang.toLowerCase() === 'en-us') ||
          voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('en-us')) ||
          null;
      }
    };
    pickVoice();
    window.speechSynthesis.addEventListener('voiceschanged', pickVoice);
  }

  function speakCurrentItem() {
    const item = getCurrentItem();
    if (!item) return;

    if (!('speechSynthesis' in window)) {
      showTtsNotice('이 브라우저는 음성 재생(TTS)을 지원하지 않습니다.');
      return;
    }

    const voices = window.speechSynthesis.getVoices() || [];
    if (voices.length > 0) {
      state.voicesLoaded = true;
      state.enUsVoice =
        voices.find((v) => v.lang && v.lang.toLowerCase() === 'en-us') ||
        voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('en-us')) ||
        null;
    }

    if (state.voicesLoaded && !state.enUsVoice) {
      showTtsNotice('기기에 en-US 음성이 설치되어 있지 않아 영문 음성을 재생할 수 없습니다.');
      return;
    }

    // 예문에 한글이 포함돼 있으면 term만, 영문 예문이면 대괄호 제거한 예문 전체를 읽음
    const hasKorean = /[가-힣]/.test(item.example);
    const textToSpeak = hasKorean
      ? item.term
      : item.example.replace(/[\[\]]/g, '');

    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(textToSpeak);
    utterance.lang = 'en-US';
    utterance.rate = state.ttsRate;
    if (state.enUsVoice) {
      utterance.voice = state.enUsVoice;
    }

    els.ttsNotice.classList.add('hidden');
    window.speechSynthesis.speak(utterance);
  }

  function showTtsNotice(message) {
    els.ttsNotice.textContent = message;
    els.ttsNotice.classList.remove('hidden');
  }

  function toggleTtsRate() {
    state.ttsRate = state.ttsRate === 1.0 ? 0.85 : 1.0;
    try {
      localStorage.setItem(STORAGE_KEY_TTS_RATE, String(state.ttsRate));
    } catch {
      // ignore
    }
    updateTtsRateButton();
  }

  // --- Event Listeners ---
  els.modeCloze.addEventListener('click', () => setMode('cloze'));
  els.modeFlashcard.addEventListener('click', () => setMode('flashcard'));
  els.flashcardSurface.addEventListener('click', toggleFlashcard);

  els.actionRevealBtn.addEventListener('click', () => {
    if (state.mode === 'cloze') {
      revealClozeAnswer();
    } else {
      toggleFlashcard();
    }
  });

  els.nextBtn.addEventListener('click', goToNextCard);
  els.ttsPlayBtn.addEventListener('click', speakCurrentItem);
  els.ttsRateBtn.addEventListener('click', toggleTtsRate);

  document.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    if (event.code === 'Space') {
      event.preventDefault();
      if (state.mode === 'cloze') {
        revealClozeAnswer();
      } else {
        toggleFlashcard();
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      goToNextCard();
      return;
    }

    if (event.key === 'r' || event.key === 'R') {
      event.preventDefault();
      speakCurrentItem();
      return;
    }

    if (state.mode === 'cloze' && !state.answered && ['1', '2', '3'].includes(event.key)) {
      const idx = parseInt(event.key, 10) - 1;
      const choice = state.currentChoices[idx];
      if (choice) {
        event.preventDefault();
        handleChoiceSelect(choice);
      }
    }
  });

  // --- Bootstrap ---
  initVoices();
  loadData().catch((err) => {
    showBanner(`데이터를 불러오는 중 오류가 발생했습니다: ${err.message}`);
  });
})();
