(() => {
  'use strict';

  /* ========================================================================
     Constants & Storage Keys
     ======================================================================== */
  const STORAGE_KEYS = {
    theme: 'calc02_theme',
    history: 'calc02_history',
  };

  const MAX_HISTORY_ITEMS = 50;
  const MAX_OPERAND_DIGITS = 16;
  const OPERATORS = new Set(['+', '−', '×', '÷']);
  const MULT_DIV = new Set(['×', '÷']);

  /* ========================================================================
     DOM References
     ======================================================================== */
  const el = {
    displayBezel: document.getElementById('display-bezel'),
    displayBadge: document.getElementById('display-badge'),
    expressionDisplay: document.getElementById('expression-display'),
    resultScrollWrap: document.getElementById('result-scroll-wrap'),
    resultDisplay: document.getElementById('result-display'),
    previewDisplay: document.getElementById('preview-display'),
    keypad: document.getElementById('calc-keypad'),
    btnCopy: document.getElementById('btn-copy'),
    copyLabel: document.getElementById('copy-label'),
    btnTheme: document.getElementById('btn-theme'),
    btnHistory: document.getElementById('btn-history'),
    historyDot: document.getElementById('history-dot'),
    historyDrawer: document.getElementById('history-drawer'),
    drawerBackdrop: document.getElementById('drawer-backdrop'),
    btnCloseHistory: document.getElementById('btn-close-history'),
    btnClearHistory: document.getElementById('btn-clear-history'),
    historyList: document.getElementById('history-list'),
    historyEmpty: document.getElementById('history-empty'),
    btnShortcuts: document.getElementById('btn-shortcuts'),
    shortcutsPopover: document.getElementById('shortcuts-popover'),
    btnCloseShortcuts: document.getElementById('btn-close-shortcuts'),
    toast: document.getElementById('toast'),
  };

  /* ========================================================================
     Application State
     tokens holds alternating numbers & operators as strings:
       e.g. ['1250', '×', '4', '+', '30']
     Unary minus is stored attached to a number token (e.g. '-5') or as a
     pending '-' token right after '×'/'÷' or at index 0.
     ======================================================================== */
  const state = {
    tokens: [],
    lastExpression: '',
    justEvaluated: false,
    error: null,           // { type: 'div0' | 'overflow' | 'incomplete' | 'invalid', message: string }
    savedTokensOnError: null,
    history: loadHistory(),
  };

  let toastTimer = null;
  let copyTimer = null;

  /* ========================================================================
     Safe Math Expression Engine (No eval / No Function)
     ======================================================================== */

  /**
   * Normalize a numeric result: remove -0, fix IEEE-754 floating artifacts,
   * and check for overflow/NaN.
   */
  function normalizeNumber(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) {
      return { ok: false, error: { type: 'invalid', message: 'Invalid calculation' } };
    }
    if (!Number.isFinite(value)) {
      return { ok: false, error: { type: 'overflow', message: 'Result too large' } };
    }
    if (Object.is(value, -0) || Math.abs(value) === 0) {
      return { ok: true, value: 0 };
    }
    // Round to 12 significant digits to eliminate 0.1 + 0.2 = 0.30000000000000004
    const rounded = Number(value.toPrecision(12));
    if (!Number.isFinite(rounded)) {
      return { ok: false, error: { type: 'overflow', message: 'Result too large' } };
    }
    return { ok: true, value: Object.is(rounded, -0) ? 0 : rounded };
  }

  /**
   * Convert a JS number into a clean raw decimal or scientific string.
   */
  function numberToRawString(num) {
    if (num === 0) return '0';
    const abs = Math.abs(num);
    if (abs >= 1e12 || abs < 1e-9) {
      return num.toExponential(8).replace(/(?:\.0+|(\.\d+?)0+)e/, '$1e');
    }
    return String(num);
  }

  /**
   * Format a raw numeric string with thousands commas while preserving
   * trailing decimals / zeros during active typing (e.g. "1234.50" -> "1,234.50").
   */
  function formatNumberString(raw) {
    if (!raw) return '';
    if (raw === '-') return '−';
    if (raw.includes('e') || raw.includes('E')) {
      return raw.replace('-', '−');
    }

    const isNegative = raw.startsWith('-');
    const unsigned = isNegative ? raw.slice(1) : raw;
    const dotIndex = unsigned.indexOf('.');
    const intPart = dotIndex === -1 ? unsigned : unsigned.slice(0, dotIndex);
    const fracPart = dotIndex === -1 ? '' : unsigned.slice(dotIndex);

    const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (isNegative ? '−' : '') + formattedInt + fracPart;
  }

  /**
   * Check whether a string represents a valid numeric token (not just "-" or ".").
   */
  function isNumericToken(token) {
    if (typeof token !== 'string' || token === '' || token === '-' || token === '.') {
      return false;
    }
    return /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(token);
  }

  /**
   * Format an array of tokens into a human-readable spaced math string.
   */
  function formatExpression(tokens) {
    if (!tokens.length) return '0';
    const parts = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (OPERATORS.has(t)) {
        // Pending unary minus right after ×/÷ or at the very start
        const prev = tokens[i - 1];
        if (t === '−' && (i === 0 || OPERATORS.has(prev))) {
          parts.push('−');
        } else {
          parts.push(` ${t} `);
        }
      } else {
        parts.push(formatNumberString(t));
      }
    }
    return parts.join('').replace(/\s{2,}/g, ' ').trim();
  }

  /**
   * Recursive-descent evaluator for validated token arrays.
   * Supports +, −, ×, ÷ with full PEMDAS precedence and unary minus.
   */
  function evaluateTokens(tokens) {
    if (!tokens.length) {
      return { ok: true, value: 0, isIncomplete: false };
    }

    // Check if expression ends on an operator
    const last = tokens[tokens.length - 1];
    if (OPERATORS.has(last)) {
      return {
        ok: false,
        isIncomplete: true,
        error: { type: 'incomplete', message: 'Enter a number to calculate' },
      };
    }

    let pos = 0;

    function parseExpression() {
      let left = parseTerm();
      if (!left.ok) return left;

      while (pos < tokens.length && (tokens[pos] === '+' || tokens[pos] === '−')) {
        const op = tokens[pos++];
        const right = parseTerm();
        if (!right.ok) return right;
        const result = op === '+' ? left.value + right.value : left.value - right.value;
        left = normalizeNumber(result);
        if (!left.ok) return left;
      }
      return left;
    }

    function parseTerm() {
      let left = parseFactor();
      if (!left.ok) return left;

      while (pos < tokens.length && (tokens[pos] === '×' || tokens[pos] === '÷')) {
        const op = tokens[pos++];
        const right = parseFactor();
        if (!right.ok) return right;

        if (op === '÷' && right.value === 0) {
          return {
            ok: false,
            isIncomplete: false,
            error: { type: 'div0', message: 'Cannot divide by zero' },
          };
        }

        const result = op === '×' ? left.value * right.value : left.value / right.value;
        left = normalizeNumber(result);
        if (!left.ok) return left;
      }
      return left;
    }

    function parseFactor() {
      if (pos >= tokens.length) {
        return {
          ok: false,
          isIncomplete: true,
          error: { type: 'incomplete', message: 'Enter a number to calculate' },
        };
      }

      const token = tokens[pos];
      if (token === '−') {
        pos++;
        const next = parseFactor();
        if (!next.ok) return next;
        return normalizeNumber(-next.value);
      }

      if (isNumericToken(token)) {
        pos++;
        const num = Number(token);
        if (!Number.isFinite(num)) {
          return { ok: false, isIncomplete: false, error: { type: 'overflow', message: 'Result too large' } };
        }
        return { ok: true, value: num };
      }

      return {
        ok: false,
        isIncomplete: false,
        error: { type: 'invalid', message: 'Invalid expression' },
      };
    }

    const result = parseExpression();
    if (result.ok && pos !== tokens.length) {
      return {
        ok: false,
        isIncomplete: false,
        error: { type: 'invalid', message: 'Invalid expression' },
      };
    }
    return result;
  }

  /**
   * Returns true if the expression contains at least one binary operator
   * (so real-time preview adds useful information instead of echoing the same number).
   */
  function hasBinaryOperation(tokens) {
    if (tokens.length < 3) return false;
    for (let i = 1; i < tokens.length - 1; i++) {
      if (OPERATORS.has(tokens[i])) return true;
    }
    return false;
  }

  /**
   * Count digits (excluding minus sign and decimal point) in a number token.
   */
  function countDigits(token) {
    return token.replace(/[^0-9]/g, '').length;
  }

  /* ========================================================================
     Calculator Input Actions
     ======================================================================== */

  function clearErrorState() {
    state.error = null;
    state.savedTokensOnError = null;
  }

  function handleClear() {
    state.tokens = [];
    state.lastExpression = '';
    state.justEvaluated = false;
    clearErrorState();
    render();
  }

  function handleDigit(digit) {
    if (!/^[0-9]$/.test(digit)) return;

    if (state.error && state.error.type !== 'incomplete') {
      clearErrorState();
      state.tokens = [];
      state.lastExpression = '';
    } else if (state.error) {
      clearErrorState();
    }

    if (state.justEvaluated) {
      state.tokens = [];
      state.lastExpression = '';
      state.justEvaluated = false;
    }

    if (state.tokens.length === 0) {
      state.tokens.push(digit);
      render();
      return;
    }

    const lastIdx = state.tokens.length - 1;
    const last = state.tokens[lastIdx];

    // If last token is a pending unary minus (e.g. start of expr or after ×/÷)
    if (last === '−' && (lastIdx === 0 || OPERATORS.has(state.tokens[lastIdx - 1]))) {
      state.tokens[lastIdx] = '-' + digit;
      render();
      return;
    }

    if (OPERATORS.has(last)) {
      state.tokens.push(digit);
      render();
      return;
    }

    // Scientific notation result — start fresh operand or replace cleanly
    if (last.includes('e') || last.includes('E')) {
      state.tokens[lastIdx] = digit;
      render();
      return;
    }

    if (countDigits(last) >= MAX_OPERAND_DIGITS) {
      showToast(`Maximum ${MAX_OPERAND_DIGITS} digits per number`);
      return;
    }

    if (last === '0') {
      state.tokens[lastIdx] = digit;
    } else if (last === '-0') {
      state.tokens[lastIdx] = '-' + digit;
    } else {
      state.tokens[lastIdx] = last + digit;
    }

    render();
  }

  function handleDecimal() {
    if (state.error && state.error.type !== 'incomplete') {
      clearErrorState();
      state.tokens = [];
      state.lastExpression = '';
    } else if (state.error) {
      clearErrorState();
    }

    if (state.justEvaluated) {
      state.tokens = ['0.'];
      state.lastExpression = '';
      state.justEvaluated = false;
      render();
      return;
    }

    if (state.tokens.length === 0) {
      state.tokens.push('0.');
      render();
      return;
    }

    const lastIdx = state.tokens.length - 1;
    const last = state.tokens[lastIdx];

    if (last === '−' && (lastIdx === 0 || OPERATORS.has(state.tokens[lastIdx - 1]))) {
      state.tokens[lastIdx] = '-0.';
      render();
      return;
    }

    if (OPERATORS.has(last)) {
      state.tokens.push('0.');
      render();
      return;
    }

    if (last.includes('.') || last.includes('e') || last.includes('E')) {
      return; // Ignore duplicate decimal point in same operand
    }

    state.tokens[lastIdx] = last + '.';
    render();
  }

  function handleOperator(op) {
    if (!OPERATORS.has(op)) return;

    // Recover gracefully from a fatal error when starting a new calculation with minus or clearing
    if (state.error && state.error.type !== 'incomplete') {
      clearErrorState();
      if (op === '−') {
        state.tokens = ['−'];
        state.lastExpression = '';
        state.justEvaluated = false;
        render();
        return;
      }
      state.tokens = [];
      state.lastExpression = '';
      state.justEvaluated = false;
    } else if (state.error) {
      clearErrorState();
    }

    // Chain directly from previous result
    if (state.justEvaluated) {
      state.justEvaluated = false;
      state.lastExpression = '';
    }

    if (state.tokens.length === 0) {
      if (op === '−') {
        state.tokens.push('−');
      } else {
        // Start from 0 for +, ×, ÷ on empty screen
        state.tokens.push('0', op);
      }
      render();
      return;
    }

    const lastIdx = state.tokens.length - 1;
    const last = state.tokens[lastIdx];

    // Trim trailing decimal point on previous operand (e.g., "5." + "+" -> "5 +")
    if (!OPERATORS.has(last) && last.endsWith('.')) {
      state.tokens[lastIdx] = last.slice(0, -1) || '0';
    }

    if (OPERATORS.has(last)) {
      // Allow unary minus after × or ÷ (e.g., 5 × -2)
      if (op === '−' && MULT_DIV.has(last)) {
        state.tokens.push('−');
        render();
        return;
      }

      // If we currently have [..., '×', '−'], collapse both when pressing a new binary operator
      if (last === '−' && lastIdx > 0 && MULT_DIV.has(state.tokens[lastIdx - 1])) {
        if (op === '−') return;
        state.tokens.splice(lastIdx - 1, 2, op);
        render();
        return;
      }

      // If only leading unary minus exists and user presses +, clear it
      if (lastIdx === 0 && last === '−') {
        if (op === '+') {
          state.tokens = [];
        } else {
          state.tokens = ['0', op];
        }
        render();
        return;
      }

      // Replace previous binary operator
      state.tokens[lastIdx] = op;
      render();
      return;
    }

    state.tokens.push(op);
    render();
  }

  function handlePercent() {
    if (state.error && state.error.type !== 'incomplete') {
      return;
    }
    clearErrorState();

    if (state.tokens.length === 0) return;

    const lastIdx = state.tokens.length - 1;
    const last = state.tokens[lastIdx];

    if (OPERATORS.has(last)) return;

    const currentVal = Number(last);
    if (!Number.isFinite(currentVal)) return;

    let computed;
    // Contextual percentage: 200 + 10% -> 200 + 20, 200 − 10% -> 200 − 20
    if (lastIdx >= 2 && (state.tokens[lastIdx - 1] === '+' || state.tokens[lastIdx - 1] === '−')) {
      const prefixEval = evaluateTokens(state.tokens.slice(0, lastIdx - 1));
      if (prefixEval.ok) {
        computed = normalizeNumber(prefixEval.value * (currentVal / 100));
      } else {
        computed = normalizeNumber(currentVal / 100);
      }
    } else {
      computed = normalizeNumber(currentVal / 100);
    }

    if (!computed.ok) {
      triggerError(computed.error, false);
      return;
    }

    state.tokens[lastIdx] = numberToRawString(computed.value);
    state.justEvaluated = false;
    render();
  }

  function handleDelete() {
    // If deleting immediately after a division-by-zero error, restore previous tokens minus last char
    if (state.error && state.savedTokensOnError) {
      state.tokens = [...state.savedTokensOnError];
      clearErrorState();
      state.lastExpression = '';
      state.justEvaluated = false;
      // Fall through to remove the offending last character
    } else if (state.error && state.error.type !== 'incomplete') {
      handleClear();
      return;
    } else if (state.error) {
      clearErrorState();
      render();
      return;
    }

    if (state.justEvaluated) {
      state.lastExpression = '';
      state.justEvaluated = false;
    }

    if (state.tokens.length === 0) {
      render();
      return;
    }

    const lastIdx = state.tokens.length - 1;
    const last = state.tokens[lastIdx];

    if (OPERATORS.has(last)) {
      state.tokens.pop();
    } else if (last.includes('e') || last.includes('E')) {
      // Remove entire scientific notation result rather than breaking exponent syntax
      state.tokens.pop();
    } else if (last.length > 1) {
      const shortened = last.slice(0, -1);
      // If deleting the digit leaves just '-', turn it into unary minus operator token
      if (shortened === '-') {
        state.tokens[lastIdx] = '−';
      } else {
        state.tokens[lastIdx] = shortened;
      }
    } else {
      state.tokens.pop();
    }

    render();
  }

  function handleEquals() {
    if (state.error && state.error.type !== 'incomplete') {
      triggerShake();
      return;
    }

    if (state.tokens.length === 0) {
      state.lastExpression = '';
      state.justEvaluated = false;
      clearErrorState();
      render();
      return;
    }

    // Trim trailing decimal point on last operand cleanly
    const cleanTokens = state.tokens.map((t) =>
      !OPERATORS.has(t) && t.endsWith('.') ? t.slice(0, -1) || '0' : t
    );

    const evaluation = evaluateTokens(cleanTokens);
    const exprString = formatExpression(cleanTokens);

    if (!evaluation.ok) {
      if (evaluation.isIncomplete) {
        state.error = evaluation.error;
        state.savedTokensOnError = null;
        render();
        triggerShake();
      } else {
        state.lastExpression = `${exprString} =`;
        state.savedTokensOnError = [...cleanTokens];
        triggerError(evaluation.error, true);
      }
      return;
    }

    const resultRaw = numberToRawString(evaluation.value);
    const resultFormatted = formatNumberString(resultRaw);

    // Record in history only if expression actually performed a computation
    if (hasBinaryOperation(cleanTokens)) {
      addHistoryEntry(exprString, resultRaw, resultFormatted);
    }

    clearErrorState();
    state.lastExpression = `${exprString} =`;
    state.tokens = [resultRaw];
    state.justEvaluated = true;
    render({ popResult: true });
  }

  function triggerError(error, fatal) {
    state.error = error;
    if (fatal) {
      state.tokens = [];
      state.justEvaluated = false;
    }
    render();
    triggerShake();
  }

  function triggerShake() {
    el.displayBezel.classList.remove('is-error');
    // Force reflow so rapid repeated errors replay the shake cleanly
    void el.displayBezel.offsetWidth;
    el.displayBezel.classList.add('is-error');
  }

  /* ========================================================================
     Paste Sanitization & Parsing
     ======================================================================== */

  function tokenizePastedString(rawInput) {
    if (typeof rawInput !== 'string') return null;

    // Normalize whitespace, commas, math symbols
    const cleaned = rawInput
      .trim()
      .replace(/,/g, '')
      .replace(/\s+/g, '')
      .replace(/[*xX]/g, '×')
      .replace(/\//g, '÷')
      .replace(/-/g, '−');

    if (!cleaned) return null;

    // Reject any unsupported characters strictly
    if (/[^0-9.+−×÷]/.test(cleaned)) {
      return null;
    }

    const tokens = [];
    let i = 0;

    while (i < cleaned.length) {
      const ch = cleaned[i];

      if (OPERATORS.has(ch)) {
        const prev = tokens[tokens.length - 1];
        if (ch === '−' && (!prev || OPERATORS.has(prev))) {
          // Unary minus
          if (i + 1 < cleaned.length && /[0-9.]/.test(cleaned[i + 1])) {
            let numStr = '-';
            i++;
            let dotSeen = false;
            while (i < cleaned.length && (/[0-9]/.test(cleaned[i]) || cleaned[i] === '.')) {
              if (cleaned[i] === '.') {
                if (dotSeen) return null;
                dotSeen = true;
              }
              numStr += cleaned[i++];
            }
            if (numStr === '-' || numStr === '-.') return null;
            if (numStr.startsWith('-.')) numStr = '-0.' + numStr.slice(2);
            tokens.push(numStr);
            continue;
          } else {
            return null;
          }
        } else {
          if (!prev || OPERATORS.has(prev)) return null;
          tokens.push(ch);
          i++;
        }
      } else {
        let numStr = '';
        let dotSeen = false;
        while (i < cleaned.length && (/[0-9]/.test(cleaned[i]) || cleaned[i] === '.')) {
          if (cleaned[i] === '.') {
            if (dotSeen) return null;
            dotSeen = true;
          }
          numStr += cleaned[i++];
        }
        if (!numStr || numStr === '.') return null;
        if (numStr.startsWith('.')) numStr = '0' + numStr;
        if (countDigits(numStr) > MAX_OPERAND_DIGITS) {
          numStr = String(Number(numStr));
        }
        tokens.push(numStr);
      }
    }

    return tokens.length ? tokens : null;
  }

  function handlePasteText(text) {
    const parsed = tokenizePastedString(text);
    if (!parsed) {
      showToast('Invalid input pasted');
      triggerShake();
      return;
    }

    clearErrorState();
    state.tokens = parsed;
    state.lastExpression = '';
    state.justEvaluated = false;
    render();
    showToast('Expression pasted');
  }

  /* ========================================================================
     Rendering
     ======================================================================== */

  function applyResultSizing(text) {
    el.resultDisplay.classList.remove('size-md', 'size-sm', 'size-xs');
    const len = text.length;
    if (len > 18) {
      el.resultDisplay.classList.add('size-xs');
    } else if (len > 13) {
      el.resultDisplay.classList.add('size-sm');
    } else if (len > 9) {
      el.resultDisplay.classList.add('size-md');
    }
  }

  function updateActiveOperatorHighlight() {
    const last = state.tokens[state.tokens.length - 1];
    const activeOp = !state.error && OPERATORS.has(last) ? last : null;
    const opButtons = el.keypad.querySelectorAll('.key--operator');
    opButtons.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.value === activeOp);
    });
  }

  function render({ popResult = false } = {}) {
    // Upper expression line
    el.expressionDisplay.textContent = state.lastExpression;

    // Determine main readout, live preview, and status badge
    let mainText = '0';
    let previewText = '';
    let badgeText = 'READY';
    let badgeClass = '';
    let isFatalError = false;
    let isPreviewError = false;

    if (state.error && state.error.type !== 'incomplete') {
      isFatalError = true;
      isPreviewError = true;
      mainText = state.error.type === 'div0' ? 'Undefined' : 'Error';
      previewText = state.error.message;
      badgeText = 'ERROR';
      badgeClass = 'is-error';
    } else {
      mainText = formatExpression(state.tokens);

      if (state.error && state.error.type === 'incomplete') {
        isPreviewError = true;
        previewText = state.error.message;
        badgeText = 'INPUT';
        badgeClass = 'is-error';
      } else if (state.justEvaluated) {
        badgeText = 'RESULT';
        previewText = '';
      } else if (hasBinaryOperation(state.tokens)) {
        const last = state.tokens[state.tokens.length - 1];
        if (!OPERATORS.has(last)) {
          const liveEval = evaluateTokens(state.tokens);
          if (liveEval.ok) {
            previewText = `= ${formatNumberString(numberToRawString(liveEval.value))}`;
            badgeText = 'LIVE';
            badgeClass = 'is-live';
          } else if (!liveEval.isIncomplete) {
            isPreviewError = true;
            previewText = liveEval.error.message;
            badgeText = 'ERROR';
            badgeClass = 'is-error';
          } else {
            badgeText = 'LIVE';
            badgeClass = 'is-live';
          }
        } else {
          badgeText = 'LIVE';
          badgeClass = 'is-live';
        }
      } else if (state.tokens.length > 0) {
        badgeText = 'INPUT';
      }
    }

    el.resultDisplay.textContent = mainText;
    el.resultDisplay.classList.toggle('is-error', isFatalError);
    applyResultSizing(mainText);

    if (popResult) {
      el.resultDisplay.classList.remove('is-pop');
      void el.resultDisplay.offsetWidth;
      el.resultDisplay.classList.add('is-pop');
    }

    el.previewDisplay.textContent = previewText;
    el.previewDisplay.classList.toggle('is-error', isPreviewError);

    el.displayBadge.textContent = badgeText;
    el.displayBadge.className = `display-badge ${badgeClass}`.trim();

    if (!state.error) {
      el.displayBezel.classList.remove('is-error');
    }

    updateActiveOperatorHighlight();

    // Auto-scroll long expressions/numbers to the right so the latest entry stays visible
    el.resultScrollWrap.scrollLeft = el.resultScrollWrap.scrollWidth;
    el.expressionDisplay.scrollLeft = el.expressionDisplay.scrollWidth;
  }

  /* ========================================================================
     Copy & Toast Utilities
     ======================================================================== */

  function getCopyValue() {
    if (state.error && state.error.type !== 'incomplete') {
      return '';
    }
    if (state.tokens.length === 0) return '0';
    if (state.tokens.length === 1 && !OPERATORS.has(state.tokens[0])) {
      return state.tokens[0];
    }
    const evaluated = evaluateTokens(state.tokens);
    if (evaluated.ok) return numberToRawString(evaluated.value);
    return formatExpression(state.tokens);
  }

  async function handleCopy() {
    const val = getCopyValue();
    if (!val) {
      showToast('Nothing valid to copy');
      return;
    }

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(val);
      } else {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }

      el.btnCopy.classList.add('is-copied');
      el.copyLabel.textContent = 'Copied';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        el.btnCopy.classList.remove('is-copied');
        el.copyLabel.textContent = 'Copy';
      }, 1500);
    } catch {
      showToast('Unable to copy to clipboard');
    }
  }

  function showToast(message) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 2000);
  }

  /* ========================================================================
     Calculation History
     ======================================================================== */

  function loadHistory() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.history);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.slice(0, MAX_HISTORY_ITEMS) : [];
    } catch {
      return [];
    }
  }

  function saveHistory() {
    try {
      localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(state.history));
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }

  function addHistoryEntry(expression, resultRaw, resultFormatted) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      expression,
      resultRaw,
      resultFormatted,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    state.history.unshift(entry);
    if (state.history.length > MAX_HISTORY_ITEMS) {
      state.history.length = MAX_HISTORY_ITEMS;
    }
    saveHistory();
    renderHistory();
  }

  function renderHistory() {
    const hasItems = state.history.length > 0;
    el.historyEmpty.hidden = hasItems;
    el.btnClearHistory.disabled = !hasItems;
    el.historyDot.hidden = !hasItems;

    // Remove previous rendered items while keeping the empty placeholder node
    el.historyList.querySelectorAll('.history-item').forEach((node) => node.remove());

    if (!hasItems) return;

    const fragment = document.createDocumentFragment();
    state.history.forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'history-item';
      btn.setAttribute('role', 'listitem');
      btn.setAttribute('aria-label', `${item.expression} equals ${item.resultFormatted}. Click to reuse result.`);

      const exprEl = document.createElement('span');
      exprEl.className = 'history-item-expr';
      exprEl.textContent = `${item.expression} =`;

      const resEl = document.createElement('span');
      resEl.className = 'history-item-result';
      resEl.textContent = item.resultFormatted;

      const timeEl = document.createElement('span');
      timeEl.className = 'history-item-time';
      timeEl.textContent = item.timestamp;

      btn.append(exprEl, resEl, timeEl);
      btn.addEventListener('click', () => {
        clearErrorState();
        state.tokens = [item.resultRaw];
        state.lastExpression = `${item.expression} =`;
        state.justEvaluated = true;
        render({ popResult: true });
        toggleHistory(false);
        showToast('Result loaded');
      });

      fragment.appendChild(btn);
    });

    el.historyList.appendChild(fragment);
  }

  function toggleHistory(forceOpen) {
    const shouldOpen =
      typeof forceOpen === 'boolean' ? forceOpen : !el.historyDrawer.classList.contains('is-open');

    if (shouldOpen) {
      toggleShortcuts(false);
    }

    el.historyDrawer.classList.toggle('is-open', shouldOpen);
    el.historyDrawer.setAttribute('aria-hidden', String(!shouldOpen));
    el.drawerBackdrop.hidden = !shouldOpen;
    el.btnHistory.setAttribute('aria-expanded', String(shouldOpen));

    if (shouldOpen) {
      el.btnCloseHistory.focus({ preventScroll: true });
    }
  }

  function clearAllHistory() {
    state.history = [];
    saveHistory();
    renderHistory();
    showToast('History cleared');
  }

  /* ========================================================================
     Shortcuts Popover & Theme Management
     ======================================================================== */

  function toggleShortcuts(forceOpen) {
    const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : el.shortcutsPopover.hidden;
    el.shortcutsPopover.hidden = !shouldOpen;
    el.btnShortcuts.setAttribute('aria-expanded', String(shouldOpen));
  }

  function initTheme() {
    let saved = null;
    try {
      saved = localStorage.getItem(STORAGE_KEYS.theme);
    } catch {
      saved = null;
    }

    if (saved === 'dark' || saved === 'light') {
      applyTheme(saved);
      return;
    }

    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(prefersDark ? 'dark' : 'light');
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    el.btnTheme.setAttribute(
      'aria-label',
      theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
    );
    try {
      localStorage.setItem(STORAGE_KEYS.theme, theme);
    } catch {
      // Ignore storage errors
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'dark' ? 'light' : 'dark');
  }

  /* ========================================================================
     Visual Key Press Feedback
     ======================================================================== */

  function flashButton(button) {
    if (!button) return;
    button.classList.add('is-pressed');
    window.setTimeout(() => button.classList.remove('is-pressed'), 120);
  }

  function getButtonForKey(key) {
    const map = {
      Enter: '#btn-equals',
      '=': '#btn-equals',
      Backspace: '#btn-delete',
      Escape: '#btn-clear',
      Delete: '#btn-clear',
      c: '#btn-clear',
      C: '#btn-clear',
      '+': '#btn-add',
      '-': '#btn-subtract',
      '*': '#btn-multiply',
      x: '#btn-multiply',
      X: '#btn-multiply',
      '/': '#btn-divide',
      '%': '#btn-percent',
      '.': '#btn-decimal',
      ',': '#btn-decimal',
    };
    if (map[key]) return document.querySelector(map[key]);
    if (/^[0-9]$/.test(key)) return document.getElementById(`btn-${key}`);
    return null;
  }

  /* ========================================================================
     Event Listeners
     ======================================================================== */

  let suppressNextKeyClick = false;
  let suppressTimer = null;

  function markKeyHandled() {
    suppressNextKeyClick = true;
    clearTimeout(suppressTimer);
    suppressTimer = window.setTimeout(() => {
      suppressNextKeyClick = false;
    }, 80);
  }

  el.keypad.addEventListener('click', (event) => {
    const button = event.target.closest('button.key');
    if (!button) return;

    // Ignore duplicate synthetic click emitted by a focused key button right after keydown
    if (event.detail === 0 && suppressNextKeyClick) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // Clear focus after mouse/touch clicks so subsequent keyboard Enter always evaluates '='
    if (event.detail > 0) {
      button.blur();
    }

    flashButton(button);
    const { action, value } = button.dataset;

    switch (action) {
      case 'digit':
        handleDigit(value);
        break;
      case 'decimal':
        handleDecimal();
        break;
      case 'operator':
        handleOperator(value);
        break;
      case 'percent':
        handlePercent();
        break;
      case 'delete':
        handleDelete();
        break;
      case 'clear':
        handleClear();
        break;
      case 'equals':
        handleEquals();
        break;
    }
  });

  document.addEventListener('keydown', (event) => {
    const { key, ctrlKey, metaKey, altKey } = event;

    // Allow browser shortcuts (reload, dev tools, tab switch, etc.) except Ctrl+C/V
    if (ctrlKey || metaKey) {
      if (key.toLowerCase() === 'c') {
        const selection = window.getSelection ? window.getSelection().toString() : '';
        if (!selection) {
          event.preventDefault();
          handleCopy();
        }
      }
      return;
    }

    if (altKey) return;

    // Escape closes overlays first before clearing the calculator
    if (key === 'Escape') {
      if (!el.shortcutsPopover.hidden) {
        event.preventDefault();
        event.stopPropagation();
        toggleShortcuts(false);
        return;
      }
      if (el.historyDrawer.classList.contains('is-open')) {
        event.preventDefault();
        event.stopPropagation();
        toggleHistory(false);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(getButtonForKey(key));
      handleClear();
      return;
    }

    // Tool shortcuts
    if (key === '?') {
      event.preventDefault();
      toggleShortcuts();
      return;
    }
    if (key.toLowerCase() === 'h') {
      event.preventDefault();
      toggleHistory();
      return;
    }

    // Don't hijack Enter/Space when focused on header/drawer UI buttons
    const active = document.activeElement;
    if (
      active &&
      active.tagName === 'BUTTON' &&
      !active.classList.contains('key') &&
      (key === 'Enter' || key === ' ')
    ) {
      return;
    }

    const matchedBtn = getButtonForKey(key);

    if (/^[0-9]$/.test(key)) {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleDigit(key);
    } else if (key === '.' || key === ',') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleDecimal();
    } else if (key === '+') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleOperator('+');
    } else if (key === '-') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleOperator('−');
    } else if (key === '*' || key.toLowerCase() === 'x') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleOperator('×');
    } else if (key === '/') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleOperator('÷');
    } else if (key === '%') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handlePercent();
    } else if (key === 'Enter' || key === '=') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleEquals();
    } else if (key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleDelete();
    } else if (key === 'Delete' || key.toLowerCase() === 'c') {
      event.preventDefault();
      event.stopPropagation();
      markKeyHandled();
      flashButton(matchedBtn);
      handleClear();
    }
  }, true);

  document.addEventListener('paste', (event) => {
    const text = (event.clipboardData || window.clipboardData)?.getData('text');
    if (typeof text === 'string') {
      event.preventDefault();
      handlePasteText(text);
    }
  });

  // Header & Drawer controls
  el.btnCopy.addEventListener('click', handleCopy);
  el.btnTheme.addEventListener('click', toggleTheme);
  el.btnHistory.addEventListener('click', () => toggleHistory());
  el.btnCloseHistory.addEventListener('click', () => toggleHistory(false));
  el.drawerBackdrop.addEventListener('click', () => toggleHistory(false));
  el.btnClearHistory.addEventListener('click', clearAllHistory);

  el.btnShortcuts.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleShortcuts();
  });
  el.btnCloseShortcuts.addEventListener('click', () => toggleShortcuts(false));

  document.addEventListener('click', (event) => {
    if (
      !el.shortcutsPopover.hidden &&
      !el.shortcutsPopover.contains(event.target) &&
      !el.btnShortcuts.contains(event.target)
    ) {
      toggleShortcuts(false);
    }
  });

  /* ========================================================================
     Initialization
     ======================================================================== */
  initTheme();
  renderHistory();
  render();
})();
