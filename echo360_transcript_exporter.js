/*
 * General Echo360 / EchoVideo Transcript Exporter
 *
 * Run from Chrome/Edge DevTools -> Sources -> Snippets while viewing the
 * Echo360 class list for a course. It processes only recordings visible to the
 * currently signed-in account and downloads one local ZIP.
 *
 * The exporter lets you choose recordings, tries to retain the original VTT,
 * creates cleaned timestamped TXT files, and falls back to the visible
 * transcript panel when a direct transcript response is unavailable.
 *
 * It does not download lecture video/audio, transmit data, or bypass access.
 */

(async () => {
  'use strict';

  const CONFIG = {
    frameLoadTimeoutMs: 40_000,
    transcriptNetworkTimeoutMs: 22_000,
    transcriptDomTimeoutMs: 15_000,
    candidateFetchTimeoutMs: 9_000,
    pollMs: 500,
    betweenRecordingsMs: 450,
    maxTranscriptBytes: 25 * 1024 * 1024,
  };

  const UI_PREFIX = 'general-echo-transcript-exporter';
  const encoder = new TextEncoder();
  let stopRequested = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const normaliseSpace = (value) => String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  function sanitiseSegment(value, fallback = 'untitled', maxLength = 140) {
    const clean = (normaliseSpace(value) || fallback)
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, maxLength);
    return clean || fallback;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
  }

  function decodeHtml(value) {
    const textarea = document.createElement('textarea');
    textarea.innerHTML = String(value ?? '');
    return textarea.value;
  }

  function absoluteUrl(value, base = location.href) {
    try {
      return new URL(value, base).href;
    } catch {
      return null;
    }
  }

  function looksLikeEcho360() {
    return /echo(?:video|360)/i.test(`${location.hostname} ${document.title}`)
      || Boolean(document.querySelector('[data-test-lessonid], a[href*="/lesson/"]'));
  }

  function detectedCourseName() {
    const selectors = [
      '[data-test-name="course-name"]', '[data-testid="course-name"]',
      '[data-test-name="section-name"]', '[data-testid="section-name"]',
      '.course-title', '.section-title', 'header h1', 'main h1', 'h1', 'h2',
    ];

    for (const selector of selectors) {
      const text = normaliseSpace(document.querySelector(selector)?.textContent);
      if (text && !/^(classes?|class list|library|echo(?:video|360))$/i.test(text)) return text;
    }

    const title = normaliseSpace(document.title)
      .replace(/\s*[|–-]\s*Echo(?:Video|360).*$/i, '')
      .replace(/^Echo(?:Video|360)\s*[|–-]\s*/i, '');
    return title || 'Echo360 Course';
  }

  function dateFromLessonId(lessonId) {
    return String(lessonId).match(
      /_(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)_(?:\d{4}-\d{2}-\d{2}T|$)/,
    )?.[1] || '';
  }

  function friendlyDate(isoValue) {
    if (!isoValue) return '';
    const date = new Date(isoValue);
    if (Number.isNaN(date.getTime())) return isoValue;
    return date.toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  }

  function lessonIdFromElement(element) {
    const direct = element.getAttribute?.('data-test-lessonid');
    if (direct) return direct;
    const link = element.matches?.('a[href*="/lesson/"]')
      ? element
      : element.querySelector?.('a[href*="/lesson/"]');
    const href = link ? absoluteUrl(link.getAttribute('href')) : null;
    return href ? decodeURIComponent(new URL(href).pathname.match(/\/lesson\/([^/]+)/)?.[1] || '') : '';
  }

  function lessonUrlFromElement(element, lessonId) {
    const link = element.matches?.('a[href*="/lesson/"]')
      ? element
      : element.querySelector?.('a[href*="/lesson/"]');
    const direct = link ? absoluteUrl(link.getAttribute('href')) : null;
    if (direct) {
      const parsed = new URL(direct);
      if (!/\/classroom\/?$/i.test(parsed.pathname)) parsed.pathname = `${parsed.pathname.replace(/\/$/, '')}/classroom`;
      return parsed.href;
    }
    return new URL(`/lesson/${encodeURIComponent(lessonId)}/classroom`, location.origin).href;
  }

  function lessonTitle(row, index) {
    const selectors = [
      '[data-test-name="class-name"]', '[data-test-name="lesson-name"]',
      '[data-test-name="class-title"]', '.class-name', '.lesson-name',
      'a[href*="/lesson/"]', 'h1', 'h2', 'h3', 'h4', 'h5',
    ];
    for (const selector of selectors) {
      for (const element of row.querySelectorAll(selector)) {
        const text = normaliseSpace(element.textContent);
        if (text.length >= 3 && text.length <= 240) return text;
      }
    }

    const useful = String(row.innerText || '')
      .split(/\r?\n/)
      .map(normaliseSpace)
      .find((line) => line.length >= 3
        && line.length <= 240
        && !/^(play|view|available|unavailable|live|future|video|audio)$/i.test(line));
    return useful || `Recording ${index + 1}`;
  }

  function scanLessons(targetMap) {
    const candidates = new Set([
      ...document.querySelectorAll('[data-test-lessonid]'),
      ...[...document.querySelectorAll('a[href*="/lesson/"]')]
        .map((link) => link.closest('[data-test-lessonid], .class-row, [role="row"], li, article') || link),
    ]);

    for (const row of candidates) {
      const lessonId = lessonIdFromElement(row);
      if (!lessonId || targetMap.has(lessonId)) continue;

      const rowText = normaliseSpace(row.innerText || row.textContent || '');
      const className = String(row.className || '');
      const unavailable = /(?:^|\s)(?:future|live)(?:\s|$)/i.test(className)
        || /\b(?:not yet available|scheduled|future class)\b/i.test(rowText);
      const startIso = dateFromLessonId(lessonId);
      targetMap.set(lessonId, {
        lessonId,
        title: lessonTitle(row, targetMap.size),
        rowText: rowText.slice(0, 600),
        startIso,
        displayDate: friendlyDate(startIso),
        url: lessonUrlFromElement(row, lessonId),
        unavailable,
      });
    }
  }

  function scrollableElements() {
    const candidates = [
      document.scrollingElement,
      ...document.querySelectorAll(
        'main, [role="main"], .ReactVirtualized__Grid, [class*="scroll" i], [class*="list" i]',
      ),
    ].filter(Boolean);
    const unique = [...new Set(candidates)].filter((element) => {
      const maxScroll = element.scrollHeight - element.clientHeight;
      return maxScroll > 300 || element === document.scrollingElement;
    });
    return unique
      .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))
      .slice(0, 4);
  }

  async function discoverLessons() {
    const lessons = new Map();
    scanLessons(lessons);
    const scrollers = scrollableElements();
    const originals = scrollers.map((element) => ({ element, top: element.scrollTop }));

    for (const scroller of scrollers) {
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (!maxScroll) continue;
      const steps = Math.min(20, Math.max(4, Math.ceil(maxScroll / 700)));
      for (let step = 0; step <= steps; step += 1) {
        scroller.scrollTop = Math.round((maxScroll * step) / steps);
        await sleep(140);
        scanLessons(lessons);
      }
    }
    originals.forEach(({ element, top }) => { element.scrollTop = top; });

    return [...lessons.values()].sort((a, b) => {
      if (a.startIso && b.startIso) return a.startIso.localeCompare(b.startIso);
      if (a.startIso) return -1;
      if (b.startIso) return 1;
      return a.title.localeCompare(b.title);
    });
  }

  function button(label, primary = false) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    Object.assign(element.style, {
      border: primary ? '0' : '1px solid #aaa',
      background: primary ? '#111' : '#f5f5f5',
      color: primary ? '#fff' : '#111',
      borderRadius: '7px', padding: '8px 11px',
      fontWeight: primary ? '650' : '400', cursor: 'pointer',
    });
    return element;
  }

  function showLessonPicker(lessons, initialCourseName) {
    return new Promise((resolve) => {
      document.getElementById(`${UI_PREFIX}-picker`)?.remove();
      const overlay = document.createElement('div');
      overlay.id = `${UI_PREFIX}-picker`;
      Object.assign(overlay.style, {
        position: 'fixed', inset: '0', zIndex: '2147483647',
        background: 'rgba(0,0,0,.58)', display: 'grid', placeItems: 'center',
        padding: '24px', font: '14px/1.45 system-ui, sans-serif',
      });

      const modal = document.createElement('div');
      Object.assign(modal.style, {
        width: 'min(940px, 96vw)', maxHeight: '92vh', display: 'flex',
        flexDirection: 'column', background: '#fff', color: '#111',
        borderRadius: '12px', boxShadow: '0 20px 60px rgba(0,0,0,.35)', overflow: 'hidden',
      });

      const header = document.createElement('div');
      header.innerHTML = `
        <div style="font-size:20px;font-weight:750;margin-bottom:5px">Echo360 transcript export</div>
        <div style="color:#444">Select recordings and confirm the course name used for the ZIP and transcript headers.</div>
      `;
      header.style.padding = '18px 20px 12px';

      const settings = document.createElement('div');
      Object.assign(settings.style, {
        padding: '0 20px 12px', display: 'grid',
        gridTemplateColumns: 'minmax(180px, 1fr) minmax(240px, 2fr)', gap: '10px',
      });
      const courseLabel = document.createElement('label');
      courseLabel.innerHTML = '<div style="font-size:12px;color:#555;margin-bottom:3px">Course name</div>';
      const courseInput = document.createElement('input');
      courseInput.type = 'text';
      courseInput.value = initialCourseName;
      Object.assign(courseInput.style, {
        width: '100%', boxSizing: 'border-box', padding: '8px 10px',
        border: '1px solid #aaa', borderRadius: '7px',
      });
      courseLabel.appendChild(courseInput);

      const filterLabel = document.createElement('label');
      filterLabel.innerHTML = '<div style="font-size:12px;color:#555;margin-bottom:3px">Filter recordings</div>';
      const filter = document.createElement('input');
      filter.type = 'search';
      filter.placeholder = 'Search title or date…';
      Object.assign(filter.style, {
        width: '100%', boxSizing: 'border-box', padding: '8px 10px',
        border: '1px solid #aaa', borderRadius: '7px',
      });
      filterLabel.appendChild(filter);
      settings.append(courseLabel, filterLabel);

      const controls = document.createElement('div');
      Object.assign(controls.style, {
        padding: '0 20px 12px', display: 'flex', gap: '8px', flexWrap: 'wrap',
      });
      const selectAll = button('Select all');
      const clearAll = button('Clear');
      const deselectNonLectures = button('Deselect tutorials/workshops');
      controls.append(selectAll, clearAll, deselectNonLectures);

      const list = document.createElement('div');
      Object.assign(list.style, {
        overflow: 'auto', borderTop: '1px solid #ddd', borderBottom: '1px solid #ddd',
        padding: '8px 20px', flex: '1 1 auto', minHeight: '260px',
      });

      const entries = lessons.map((lesson, index) => {
        const label = document.createElement('label');
        label.dataset.search = `${lesson.title} ${lesson.rowText} ${lesson.displayDate}`.toLowerCase();
        Object.assign(label.style, {
          display: 'grid', gridTemplateColumns: '24px 1fr', gap: '8px',
          padding: '10px 4px', borderBottom: '1px solid #eee',
          cursor: lesson.unavailable ? 'not-allowed' : 'pointer',
          opacity: lesson.unavailable ? '.55' : '1',
        });
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = !lesson.unavailable;
        checkbox.disabled = lesson.unavailable;
        checkbox.dataset.index = String(index);
        checkbox.style.marginTop = '3px';
        const details = document.createElement('div');
        details.innerHTML = `
          <div style="font-weight:650">${escapeHtml(lesson.title)}</div>
          <div style="font-size:12px;color:#555;margin-top:2px">
            ${escapeHtml(lesson.displayDate || lesson.startIso || lesson.lessonId)}
            ${lesson.unavailable ? ' — not currently available' : ''}
          </div>
        `;
        label.append(checkbox, details);
        list.appendChild(label);
        return { lesson, label, checkbox };
      });

      const footer = document.createElement('div');
      Object.assign(footer.style, {
        padding: '14px 20px 18px', display: 'flex', gap: '10px',
        justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap',
      });
      const count = document.createElement('div');
      count.style.color = '#444';
      const actions = document.createElement('div');
      Object.assign(actions.style, { display: 'flex', gap: '8px' });
      const cancel = button('Cancel');
      const start = button('Export selected transcripts', true);
      actions.append(cancel, start);
      footer.append(count, actions);

      const updateCount = () => {
        const selectedCount = entries.filter(({ checkbox }) => checkbox.checked).length;
        count.textContent = `${selectedCount} of ${lessons.length} recordings selected`;
        start.disabled = selectedCount === 0;
        start.style.opacity = selectedCount ? '1' : '.45';
      };
      filter.addEventListener('input', () => {
        const query = filter.value.trim().toLowerCase();
        for (const entry of entries) {
          entry.label.style.display = !query || entry.label.dataset.search.includes(query) ? 'grid' : 'none';
        }
      });
      selectAll.addEventListener('click', () => {
        entries.forEach(({ checkbox }) => { if (!checkbox.disabled) checkbox.checked = true; });
        updateCount();
      });
      clearAll.addEventListener('click', () => {
        entries.forEach(({ checkbox }) => { checkbox.checked = false; });
        updateCount();
      });
      deselectNonLectures.addEventListener('click', () => {
        entries.forEach(({ checkbox, lesson }) => {
          if (/\b(?:ilab|i-lab|tutorial|tute|consultation|pass|workshop|seminar|lab)\b/i.test(
            `${lesson.title} ${lesson.rowText}`,
          )) checkbox.checked = false;
        });
        updateCount();
      });
      list.addEventListener('change', updateCount);
      cancel.addEventListener('click', () => {
        overlay.remove();
        resolve(null);
      });
      start.addEventListener('click', () => {
        const selected = entries.filter(({ checkbox }) => checkbox.checked).map(({ lesson }) => lesson);
        const courseName = normaliseSpace(courseInput.value) || initialCourseName || 'Echo360 Course';
        overlay.remove();
        resolve({ selected, courseName });
      });

      modal.append(header, settings, controls, list, footer);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
      updateCount();
      filter.focus();
    });
  }

  function createProgressPanel(total, courseName) {
    document.getElementById(`${UI_PREFIX}-progress`)?.remove();
    const panel = document.createElement('div');
    panel.id = `${UI_PREFIX}-progress`;
    Object.assign(panel.style, {
      position: 'fixed', right: '18px', bottom: '18px', width: '450px',
      maxWidth: 'calc(100vw - 36px)', zIndex: '2147483647', background: '#fff',
      color: '#111', border: '1px solid #aaa', borderRadius: '10px',
      boxShadow: '0 8px 30px rgba(0,0,0,.25)', padding: '14px',
      font: '13px/1.4 system-ui, sans-serif',
    });
    const title = document.createElement('div');
    title.textContent = `${courseName} transcript export`;
    Object.assign(title.style, { fontWeight: '750', fontSize: '15px' });
    const summary = document.createElement('div');
    summary.textContent = `Preparing ${total} recording${total === 1 ? '' : 's'}…`;
    Object.assign(summary.style, { margin: '5px 0 8px', color: '#444' });
    const barOuter = document.createElement('div');
    Object.assign(barOuter.style, {
      height: '8px', borderRadius: '99px', overflow: 'hidden',
      background: '#e7e7e7', marginBottom: '9px',
    });
    const bar = document.createElement('div');
    Object.assign(bar.style, {
      width: '0%', height: '100%', background: '#222', transition: 'width .2s ease',
    });
    barOuter.appendChild(bar);
    const logBox = document.createElement('div');
    Object.assign(logBox.style, {
      maxHeight: '245px', overflow: 'auto', background: '#f7f7f7',
      borderRadius: '6px', padding: '8px',
    });
    const buttons = document.createElement('div');
    Object.assign(buttons.style, {
      display: 'flex', justifyContent: 'space-between', gap: '8px', marginTop: '10px',
    });
    const stop = button('Stop after current recording');
    const close = button('Hide');
    stop.addEventListener('click', () => {
      stopRequested = true;
      stop.disabled = true;
      stop.textContent = 'Stop requested';
    });
    close.addEventListener('click', () => panel.remove());
    buttons.append(stop, close);
    panel.append(title, summary, barOuter, logBox, buttons);
    document.body.appendChild(panel);

    return {
      log(message, type = 'info') {
        console[type === 'error' ? 'error' : type === 'warn' ? 'warn' : 'log'](`[Echo360 export] ${message}`);
        const line = document.createElement('div');
        line.textContent = `${type === 'error' ? '❌' : type === 'warn' ? '⚠️' : '•'} ${message}`;
        line.style.marginBottom = '4px';
        if (type === 'error') line.style.color = '#b00020';
        if (type === 'warn') line.style.color = '#8a5a00';
        logBox.appendChild(line);
        logBox.scrollTop = logBox.scrollHeight;
      },
      update(completed, text) {
        bar.style.width = `${total ? Math.round((completed / total) * 100) : 0}%`;
        summary.textContent = text || `${completed} of ${total} processed`;
      },
      done(text) {
        bar.style.width = '100%';
        summary.textContent = text;
        stop.style.display = 'none';
        close.textContent = 'Close';
      },
    };
  }

  function createHiddenFrame() {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    Object.assign(frame.style, {
      position: 'fixed', left: '-20000px', top: '0', width: '1280px', height: '900px',
      opacity: '0.01', pointerEvents: 'none', zIndex: '-1',
    });
    document.body.appendChild(frame);
    return frame;
  }

  async function navigateFrame(frame, url) {
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        frame.removeEventListener('load', onLoad);
        frame.removeEventListener('error', onError);
      };
      const onLoad = () => {
        try {
          if (frame.contentWindow?.location?.href === 'about:blank') return;
        } catch {
          // A cross-origin result is handled by the explicit check below.
        }
        cleanup();
        resolve();
      };
      const onError = () => { cleanup(); reject(new Error('Echo360 classroom frame failed to load')); };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Echo360 classroom did not finish loading in time'));
      }, CONFIG.frameLoadTimeoutMs);
      frame.addEventListener('load', onLoad);
      frame.addEventListener('error', onError);
      frame.src = url;
    });

    await sleep(1_100);
    try {
      if (!frame.contentDocument || !frame.contentWindow) throw new Error();
      void frame.contentDocument.body;
    } catch {
      throw new Error('The classroom opened on another origin. Open the Echo360 class list in its own tab, sign in there, and run the snippet again.');
    }
  }

  function transcriptControls(doc) {
    const controls = [];
    for (const selector of [
      '#transcripts-tab', '[role="tab"][aria-controls*="transcript" i]',
      'button[id*="transcript" i]', 'button[aria-label*="transcript" i]',
      '[data-test-name*="transcript" i]', '[data-testid*="transcript" i]',
    ]) {
      for (const element of doc.querySelectorAll(selector)) {
        if (!controls.includes(element)) controls.push(element);
      }
    }
    return controls;
  }

  function clickTranscriptControls(doc) {
    let found = false;
    for (const control of transcriptControls(doc)) {
      try {
        const label = normaliseSpace(control.getAttribute('aria-label') || control.textContent || control.id);
        if (!/transcript/i.test(label) && control.id !== 'transcripts-tab') continue;
        if (control.getAttribute('aria-selected') !== 'true') {
          control.dispatchEvent(new MouseEvent('click', {
            bubbles: true, cancelable: true, view: doc.defaultView,
          }));
        }
        found = true;
      } catch {
        // Try the remaining compatible controls.
      }
    }
    return found;
  }

  function muteFrameMedia(doc) {
    for (const media of doc.querySelectorAll('video, audio')) {
      try {
        media.muted = true;
        media.volume = 0;
      } catch {
        // Ignore media wrappers with read-only properties.
      }
    }
  }

  function frameTitle(doc, fallback) {
    for (const selector of [
      '[data-test-name="lesson-title"]', '[data-test-name="class-name"]',
      'meta[property="og:title"]', 'h1',
    ]) {
      const element = doc.querySelector(selector);
      const value = selector.startsWith('meta') ? element?.getAttribute('content') : element?.textContent;
      const text = normaliseSpace(value);
      if (text && !/^echo(?:video|360)?$/i.test(text)) return text;
    }
    return normaliseSpace(doc.title).replace(/\s*[|–-]\s*Echo(?:Video|360).*$/i, '') || fallback;
  }

  function transcriptLikeUrls(frame) {
    const urls = new Set();
    const add = (value, base) => {
      const url = absoluteUrl(value, base || frame.src);
      if (url && /(?:transcript|\.vtt(?:$|[?#]))/i.test(url)) urls.add(url);
    };

    try {
      frame.contentWindow.performance.getEntriesByType('resource').forEach((entry) => add(entry.name));
    } catch {
      // Performance entries are best effort.
    }

    try {
      const doc = frame.contentDocument;
      for (const element of doc.querySelectorAll('[href], [src], [data-src]')) {
        add(element.getAttribute('href') || element.getAttribute('src') || element.getAttribute('data-src'), doc.baseURI);
      }
      const rawHtml = String(doc.documentElement?.innerHTML || '')
        .replace(/\\u002[fF]/g, '/')
        .replace(/\\\//g, '/');
      (rawHtml.match(/https?:\/\/[^"'<>\s\\]*(?:transcript|\.vtt)[^"'<>\s\\]*/gi) || [])
        .forEach((url) => add(decodeHtml(url), doc.baseURI));
    } catch {
      // DOM URL discovery is best effort.
    }
    return [...urls];
  }

  function transcriptCandidateUrls(sourceUrls) {
    const candidates = new Set();
    for (const sourceUrl of sourceUrls) {
      let parsed;
      try {
        parsed = new URL(sourceUrl, location.href);
      } catch {
        continue;
      }
      parsed.hash = '';
      candidates.add(parsed.href);

      if (/transcript/i.test(parsed.pathname)) {
        const vtt = new URL(parsed.href);
        vtt.searchParams.set('format', 'vtt');
        if (!/transcript-file/i.test(vtt.pathname)) {
          vtt.pathname = /transcript\/?$/i.test(vtt.pathname)
            ? vtt.pathname.replace(/transcript\/?$/i, 'transcript-file')
            : vtt.pathname.replace(/transcript/i, 'transcript-file');
        }
        candidates.add(vtt.href);
      }
    }
    return [...candidates].sort((a, b) => {
      const score = (url) => (/transcript-file/i.test(url) ? 0 : /\.vtt/i.test(url) ? 1 : 2);
      return score(a) - score(b);
    });
  }

  function secondsValue(value, key = '') {
    if (value == null || value === '') return null;
    if (typeof value === 'string' && value.includes(':')) {
      const parts = value.split(':').map(Number);
      if (parts.every(Number.isFinite)) return parts.reduce((total, part) => total * 60 + part, 0);
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    if (/(?:ms|millisecond)/i.test(key)) return numeric / 1000;
    return numeric > 100_000 ? numeric / 1000 : numeric;
  }

  function vttTimestamp(seconds) {
    const totalMs = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
    const hours = Math.floor(totalMs / 3_600_000);
    const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
    const secs = Math.floor((totalMs % 60_000) / 1000);
    const ms = totalMs % 1000;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  function jsonToCues(value) {
    const cues = [];
    const visited = new Set();
    const walk = (node) => {
      if (!node || typeof node !== 'object' || visited.has(node)) return;
      visited.add(node);
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }

      const textKeys = ['text', 'cueText', 'transcript', 'content', 'caption', 'displayText'];
      const startKeys = ['start', 'startTime', 'start_time', 'startMs', 'startTimeMs', 'begin'];
      const endKeys = ['end', 'endTime', 'end_time', 'endMs', 'endTimeMs', 'finish'];
      const textKey = textKeys.find((key) => typeof node[key] === 'string' && normaliseSpace(node[key]));
      const startKey = startKeys.find((key) => node[key] != null);
      if (textKey && startKey) {
        const start = secondsValue(node[startKey], startKey);
        const endKey = endKeys.find((key) => node[key] != null);
        const end = endKey ? secondsValue(node[endKey], endKey) : null;
        if (start != null) {
          cues.push({
            start,
            end: end != null && end > start ? end : start + 4,
            text: normaliseSpace(decodeHtml(node[textKey]).replace(/<[^>]+>/g, ' ')),
          });
        }
      }
      Object.values(node).forEach(walk);
    };
    walk(value);

    const unique = new Map();
    cues.filter((cue) => cue.text).sort((a, b) => a.start - b.start).forEach((cue) => {
      const key = `${cue.start.toFixed(3)}|${cue.text}`;
      if (!unique.has(key)) unique.set(key, cue);
    });
    return [...unique.values()];
  }

  function cuesToVtt(cues) {
    const lines = ['WEBVTT', ''];
    cues.forEach((cue, index) => {
      lines.push(String(index + 1), `${vttTimestamp(cue.start)} --> ${vttTimestamp(cue.end)}`, cue.text, '');
    });
    return lines.join('\n');
  }

  function responseTextToVtt(text, contentType = '') {
    const clean = String(text || '').replace(/^\uFEFF/, '');
    if (/^\s*WEBVTT\b/i.test(clean) || /\d{1,2}:\d{2}:\d{2}[.,]\d{3}\s*-->/m.test(clean)) return clean;

    if (/json/i.test(contentType) || /^[\s\[{]/.test(clean)) {
      try {
        const parsed = JSON.parse(clean);
        const direct = [];
        const findStrings = (node) => {
          if (typeof node === 'string') {
            if (/^\s*WEBVTT\b/i.test(node) || /-->/.test(node)) direct.push(node);
          } else if (Array.isArray(node)) {
            node.forEach(findStrings);
          } else if (node && typeof node === 'object') {
            Object.values(node).forEach(findStrings);
          }
        };
        findStrings(parsed);
        if (direct.length) return direct.sort((a, b) => b.length - a.length)[0];
        const cues = jsonToCues(parsed);
        if (cues.length) return cuesToVtt(cues);
      } catch {
        // The response was not usable JSON.
      }
    }
    return null;
  }

  async function fetchTranscriptCandidate(frame, url) {
    const AbortControllerClass = frame.contentWindow?.AbortController || AbortController;
    const controller = new AbortControllerClass();
    const timeout = setTimeout(() => controller.abort(), CONFIG.candidateFetchTimeoutMs);
    try {
      const fetcher = frame.contentWindow?.fetch?.bind(frame.contentWindow) || fetch;
      const response = await fetcher(url, {
        method: 'GET', credentials: 'include', cache: 'no-store', signal: controller.signal,
        headers: { Accept: 'text/vtt,text/plain,application/json;q=0.9,*/*;q=0.5' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const length = Number(response.headers.get('content-length') || 0);
      if (length > CONFIG.maxTranscriptBytes) throw new Error('response was too large to be a transcript');
      const text = await response.text();
      if (text.length > CONFIG.maxTranscriptBytes) throw new Error('response was too large to be a transcript');
      const vtt = responseTextToVtt(text, response.headers.get('content-type') || '');
      if (!vtt) throw new Error('response was not usable VTT or transcript JSON');
      return { vtt, finalUrl: response.url || url };
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('request timed out');
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function findNetworkTranscript(frame, progress) {
    const deadline = Date.now() + CONFIG.transcriptNetworkTimeoutMs;
    const attempted = new Set();
    let candidateCount = 0;

    while (Date.now() < deadline) {
      const doc = frame.contentDocument;
      clickTranscriptControls(doc);
      muteFrameMedia(doc);
      const candidates = transcriptCandidateUrls(transcriptLikeUrls(frame));
      candidateCount = Math.max(candidateCount, candidates.length);
      for (const candidate of candidates) {
        if (attempted.has(candidate)) continue;
        attempted.add(candidate);
        try {
          return await fetchTranscriptCandidate(frame, candidate);
        } catch (error) {
          progress.log(`Transcript candidate rejected: ${error.message}`, 'warn');
        }
      }
      await sleep(CONFIG.pollMs);
    }

    if (!candidateCount) throw new Error('no transcript download request appeared');
    throw new Error(`found ${candidateCount} transcript-like request(s), but none returned usable data`);
  }

  function cleanCueText(value) {
    let text = String(value || '');
    const voice = text.match(/<v(?:\.[^\s>]+)?\s+([^>]+)>/i)?.[1];
    text = normaliseSpace(decodeHtml(text).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '));
    return voice && text ? `${normaliseSpace(voice)}: ${text}` : text;
  }

  function parseVtt(vttText) {
    const blocks = String(vttText || '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .split(/\n{2,}/);
    const cues = [];
    for (const block of blocks) {
      const lines = block.split('\n').map((line) => line.trimEnd());
      const timingIndex = lines.findIndex((line) => line.includes('-->'));
      if (timingIndex < 0) continue;
      const match = lines[timingIndex].match(/(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})/);
      if (!match) continue;
      const start = Number(match[1] || 0) * 3600
        + Number(match[2]) * 60
        + Number(match[3])
        + Number(match[4]) / 1000;
      const text = cleanCueText(lines.slice(timingIndex + 1).join(' '));
      if (text) cues.push({ start, text });
    }

    return cues.filter((cue, index) => !index || cue.text !== cues[index - 1].text);
  }

  function plainTimestamp(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    return hours
      ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
      : `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function vttToTimestampedText(vttText) {
    return parseVtt(vttText).map((cue) => `[${plainTimestamp(cue.start)}] ${cue.text}`).join('\n');
  }

  function transcriptGrid(doc) {
    return doc.querySelector(
      '.ReactVirtualized__Grid, [role="grid"][class*="transcript" i], '
      + '[data-test-name*="transcript" i] [role="grid"], [aria-label*="transcript" i] [role="grid"]',
    );
  }

  function transcriptPanelExists(doc) {
    return Boolean(
      transcriptGrid(doc)
      || doc.querySelector('#transcripts-tab[aria-selected="true"]')
      || doc.querySelector('[aria-label*="transcript" i] dd span, [data-test-name*="transcript" i] dd span'),
    );
  }

  function collectVisibleTranscriptRows(doc, grid, output, sequence) {
    const scope = grid || doc;
    const spans = [...scope.querySelectorAll(
      'dd span, [role="row"] span, [data-test-name*="transcript" i] span',
    )];
    for (const span of spans) {
      const text = normaliseSpace(span.textContent);
      if (text.length < 2 || /^(transcript|search|download|speaker)$/i.test(text)) continue;
      const row = span.closest('[role="row"], dd, [data-index], [aria-rowindex]') || span.parentElement;
      const rowText = normaliseSpace(row?.innerText || row?.textContent || text);
      const time = rowText.match(/\b(?:(\d{1,2}):)?\d{1,2}:\d{2}\b/)?.[0] || '';
      const cleaned = normaliseSpace(rowText.replace(time, ''));
      if (!cleaned || /^(speaker\s*\d*:?\s*)$/i.test(cleaned)) continue;

      const styleTop = Number.parseFloat(row?.style?.top || '');
      const rowIndex = Number(row?.getAttribute('aria-rowindex') || row?.getAttribute('data-index') || Number.NaN);
      const order = Number.isFinite(rowIndex)
        ? rowIndex
        : Number.isFinite(styleTop) ? styleTop : sequence.value++;
      const key = `${order}|${cleaned}`;
      if (!output.has(key)) output.set(key, { order, time, text: cleaned });
    }
  }

  async function extractTranscriptFromDom(frame) {
    const doc = frame.contentDocument;
    const deadline = Date.now() + CONFIG.transcriptDomTimeoutMs;
    while (Date.now() < deadline && !transcriptPanelExists(doc)) {
      clickTranscriptControls(doc);
      muteFrameMedia(doc);
      await sleep(CONFIG.pollMs);
    }

    const grid = transcriptGrid(doc);
    const rows = new Map();
    const sequence = { value: 0 };
    if (grid) {
      const originalTop = grid.scrollTop;
      grid.scrollTop = 0;
      await sleep(250);
      let previousMax = -1;
      for (let pass = 0; pass < 3; pass += 1) {
        const maxScroll = Math.max(0, grid.scrollHeight - grid.clientHeight);
        const step = Math.max(180, Math.floor((grid.clientHeight || 500) * 0.65));
        for (let top = 0; top <= maxScroll + step; top += step) {
          grid.scrollTop = Math.min(top, maxScroll);
          await sleep(130);
          collectVisibleTranscriptRows(doc, grid, rows, sequence);
        }
        if (maxScroll === previousMax) break;
        previousMax = maxScroll;
      }
      grid.scrollTop = originalTop;
    } else {
      collectVisibleTranscriptRows(doc, null, rows, sequence);
    }

    const ordered = [...rows.values()]
      .sort((a, b) => a.order - b.order)
      .filter((row, index, array) => !index || row.text !== array[index - 1].text);
    if (!ordered.length) throw new Error('the visible transcript panel contained no extractable text');
    return ordered.map((row) => `${row.time ? `[${row.time}] ` : ''}${row.text}`).join('\n');
  }

  function transcriptDocument({ courseName, lesson, actualTitle, method, sourceUrl, body }) {
    return [
      `${courseName} Recording Transcript`,
      '',
      `Title: ${actualTitle}`,
      `Scheduled: ${lesson.displayDate || lesson.startIso || 'Unknown'}`,
      `Echo360 source: ${lesson.url}`,
      `Transcript source: ${sourceUrl || 'Visible Echo360 transcript panel'}`,
      `Extraction method: ${method}`,
      '',
      'Note: This is an automated transcript and may contain recognition errors.',
      'Verify specialised terminology, formulas, symbols, names, and numerical values against official course materials.',
      '',
      '---',
      '',
      body.trim(),
      '',
    ].join('\n');
  }

  async function processLesson(frame, lesson, courseName, progress) {
    await navigateFrame(frame, lesson.url);
    const doc = frame.contentDocument;
    muteFrameMedia(doc);
    const actualTitle = frameTitle(doc, lesson.title);
    clickTranscriptControls(doc);
    await sleep(700);

    try {
      const network = await findNetworkTranscript(frame, progress);
      const body = vttToTimestampedText(network.vtt);
      if (!body) throw new Error('the VTT contained no readable cues');
      return {
        status: 'downloaded', method: 'Echo360 VTT download', actualTitle,
        sourceUrl: network.finalUrl, vtt: network.vtt,
        text: transcriptDocument({
          courseName, lesson, actualTitle, method: 'Echo360 VTT download',
          sourceUrl: network.finalUrl, body,
        }),
      };
    } catch (networkError) {
      progress.log(`Direct VTT unavailable for “${actualTitle}”: ${networkError.message}`, 'warn');
      const body = await extractTranscriptFromDom(frame);
      return {
        status: 'downloaded', method: 'Visible transcript-panel fallback', actualTitle,
        sourceUrl: '', vtt: '',
        text: transcriptDocument({
          courseName, lesson, actualTitle,
          method: 'Visible transcript-panel fallback (timestamps may be incomplete)',
          sourceUrl: '', body,
        }),
      };
    }
  }

  function csvCell(value) {
    const text = String(value ?? '');
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function uniquePath(path, usedPaths) {
    const clean = path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!usedPaths.has(clean.toLowerCase())) {
      usedPaths.add(clean.toLowerCase());
      return clean;
    }
    const slash = clean.lastIndexOf('/');
    const directory = slash >= 0 ? clean.slice(0, slash + 1) : '';
    const base = slash >= 0 ? clean.slice(slash + 1) : clean;
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const extension = dot > 0 ? base.slice(dot) : '';
    let number = 2;
    let candidate;
    do {
      candidate = `${directory}${stem} (${number})${extension}`;
      number += 1;
    } while (usedPaths.has(candidate.toLowerCase()));
    usedPaths.add(candidate.toLowerCase());
    return candidate;
  }

  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let number = 0; number < 256; number += 1) {
      let current = number;
      for (let bit = 0; bit < 8; bit += 1) {
        current = current & 1 ? 0xEDB88320 ^ (current >>> 1) : current >>> 1;
      }
      table[number] = current >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let current = 0xFFFFFFFF;
    for (const byte of bytes) current = crcTable[(current ^ byte) & 0xFF] ^ (current >>> 8);
    return (current ^ 0xFFFFFFFF) >>> 0;
  }

  function u16(value) {
    const bytes = new Uint8Array(2);
    new DataView(bytes.buffer).setUint16(0, value, true);
    return bytes;
  }

  function u32(value) {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
    return bytes;
  }

  function dosDateTime(date = new Date()) {
    const year = Math.max(1980, date.getFullYear());
    return {
      time: ((date.getHours() & 31) << 11) | ((date.getMinutes() & 63) << 5) | ((date.getSeconds() / 2) & 31),
      day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    };
  }

  function createZip(files) {
    const parts = [];
    const central = [];
    let offset = 0;
    const { time, day } = dosDateTime();
    for (const file of files) {
      const nameBytes = encoder.encode(file.path.replace(/\\/g, '/'));
      const data = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
      const checksum = crc32(data);
      const flags = 0x0800;
      const local = [
        u32(0x04034B50), u16(20), u16(flags), u16(0), u16(time), u16(day),
        u32(checksum), u32(data.byteLength), u32(data.byteLength),
        u16(nameBytes.byteLength), u16(0), nameBytes,
      ];
      const localSize = local.reduce((sum, part) => sum + part.byteLength, 0);
      parts.push(...local, data);
      central.push(
        u32(0x02014B50), u16(20), u16(20), u16(flags), u16(0), u16(time), u16(day),
        u32(checksum), u32(data.byteLength), u32(data.byteLength),
        u16(nameBytes.byteLength), u16(0), u16(0), u16(0), u16(0),
        u32(0), u32(offset), nameBytes,
      );
      offset += localSize + data.byteLength;
    }
    const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
    parts.push(...central);
    parts.push(
      u32(0x06054B50), u16(0), u16(0), u16(files.length), u16(files.length),
      u32(centralSize), u32(offset), u16(0),
    );
    return new Blob(parts, { type: 'application/zip' });
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  if (!looksLikeEcho360()) {
    alert('Open the Echo360/EchoVideo class list for a course in its own browser tab, wait for it to load, and run this snippet there.');
    return;
  }

  const lessons = await discoverLessons();
  if (!lessons.length) {
    alert('No Echo360 recording rows were found. Make sure you are on the course class-list page—not inside one recording—and wait for the list to finish loading.');
    return;
  }

  const choice = await showLessonPicker(lessons, detectedCourseName());
  if (!choice?.selected.length) return;

  const courseName = choice.courseName;
  const safeCourseName = sanitiseSegment(courseName, 'Echo360_Course', 100);
  const rootFolder = `${safeCourseName}_Echo360_Transcripts`;
  const zipName = `${rootFolder}.zip`;
  const progress = createProgressPanel(choice.selected.length, courseName);
  progress.log(`Found ${lessons.length} recordings; ${choice.selected.length} selected.`);

  const frame = createHiddenFrame();
  const outputFiles = [];
  const manifest = [];
  const usedPaths = new Set();
  const combined = [];
  const failures = [];
  let stoppedAt = choice.selected.length;

  try {
    for (let index = 0; index < choice.selected.length; index += 1) {
      if (stopRequested) {
        stoppedAt = index;
        progress.log('Stopped before the remaining recordings were processed.', 'warn');
        break;
      }

      const lesson = choice.selected[index];
      const number = String(index + 1).padStart(2, '0');
      progress.update(index, `Processing ${index + 1} of ${choice.selected.length}: ${lesson.title}`);
      progress.log(`[${index + 1}/${choice.selected.length}] ${lesson.title}`);

      try {
        const result = await processLesson(frame, lesson, courseName, progress);
        const title = sanitiseSegment(result.actualTitle || lesson.title, `Recording ${index + 1}`);
        const datePrefix = lesson.startIso ? lesson.startIso.slice(0, 10) : 'unknown-date';
        const baseName = `${number}_${datePrefix}_${title}`;
        const txtPath = uniquePath(`${rootFolder}/Individual/${baseName}.txt`, usedPaths);
        outputFiles.push({ path: txtPath, bytes: encoder.encode(result.text) });

        let vttPath = '';
        if (result.vtt) {
          vttPath = uniquePath(`${rootFolder}/Original_VTT/${baseName}.vtt`, usedPaths);
          outputFiles.push({ path: vttPath, bytes: encoder.encode(result.vtt) });
        }

        combined.push(result.text);
        manifest.push({
          order: index + 1,
          scheduled: lesson.startIso,
          class_list_title: lesson.title,
          extracted_title: result.actualTitle,
          status: result.status,
          method: result.method,
          txt_path: txtPath,
          vtt_path: vttPath,
          classroom_url: lesson.url,
          transcript_url: result.sourceUrl,
          error: '',
        });
        progress.log(`Saved “${result.actualTitle}” via ${result.method}.`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${lesson.title} (${lesson.displayDate || lesson.startIso || lesson.lessonId}): ${message}`);
        manifest.push({
          order: index + 1,
          scheduled: lesson.startIso,
          class_list_title: lesson.title,
          extracted_title: '',
          status: 'failed_or_no_transcript',
          method: '',
          txt_path: '',
          vtt_path: '',
          classroom_url: lesson.url,
          transcript_url: '',
          error: message,
        });
        progress.log(`${lesson.title}: ${message}`, 'error');
      }

      progress.update(index + 1, `${index + 1} of ${choice.selected.length} processed`);
      await sleep(CONFIG.betweenRecordingsMs);
    }
  } finally {
    frame.remove();
  }

  for (let index = stoppedAt; index < choice.selected.length; index += 1) {
    const lesson = choice.selected[index];
    manifest.push({
      order: index + 1,
      scheduled: lesson.startIso,
      class_list_title: lesson.title,
      extracted_title: '',
      status: 'not_processed_after_stop',
      method: '', txt_path: '', vtt_path: '',
      classroom_url: lesson.url, transcript_url: '', error: '',
    });
  }

  if (combined.length) {
    outputFiles.push({
      path: `${rootFolder}/00_ALL_TRANSCRIPTS.txt`,
      bytes: encoder.encode(combined.join(`\n\n${'='.repeat(100)}\n\n`)),
    });
  }

  const headers = [
    'order', 'scheduled', 'class_list_title', 'extracted_title', 'status', 'method',
    'txt_path', 'vtt_path', 'classroom_url', 'transcript_url', 'error',
  ];
  const manifestCsv = [
    headers.join(','),
    ...manifest.map((row) => headers.map((key) => csvCell(row[key])).join(',')),
  ].join('\r\n');
  outputFiles.push({
    path: `${rootFolder}/00_TRANSCRIPT_MANIFEST.csv`,
    bytes: encoder.encode(manifestCsv),
  });

  const failureText = failures.length
    ? `The following selected recordings did not yield a transcript:\n\n- ${failures.join('\n- ')}\n`
    : 'All processed recordings yielded a transcript.\n';
  outputFiles.push({
    path: `${rootFolder}/00_FAILED_OR_MISSING_TRANSCRIPTS.txt`,
    bytes: encoder.encode(failureText),
  });

  const readme = [
    `${courseName} Echo360 transcript export`,
    '',
    `Created: ${new Date().toISOString()}`,
    `Echo360 class list: ${location.href}`,
    `Selected recordings: ${choice.selected.length}`,
    `Transcripts extracted: ${combined.length}`,
    `Failed/missing transcripts: ${failures.length}`,
    '',
    'Contents:',
    '- 00_ALL_TRANSCRIPTS.txt: all successful transcripts in selected chronological order.',
    '- Individual/: one cleaned, timestamped TXT file per recording.',
    '- Original_VTT/: original WebVTT files where direct retrieval was available.',
    '- 00_TRANSCRIPT_MANIFEST.csv: dates, source URLs, extraction methods, paths, and failures.',
    '- 00_FAILED_OR_MISSING_TRANSCRIPTS.txt: recordings requiring manual review.',
    '',
    'Important:',
    '- Automated transcripts may misrecognise specialised terms, formulas, names, and numbers.',
    '- Verify important details against official slides, notes, and worked solutions.',
    '- The exporter requested only transcripts available to the currently authenticated viewer.',
    '- It did not download video or audio or send course data elsewhere.',
    '',
  ].join('\n');
  outputFiles.push({ path: `${rootFolder}/00_README.txt`, bytes: encoder.encode(readme) });

  const zip = createZip(outputFiles);
  downloadBlob(zip, zipName);
  progress.done(`Finished: ${combined.length} transcript${combined.length === 1 ? '' : 's'} saved; ${failures.length} failed or missing.`);
  progress.log(`Chrome/Edge should now download “${zipName}”.`);
})();
