/*
 * General Moodle Course Exporter
 *
 * Run from Chrome/Edge DevTools -> Sources -> Snippets while viewing a Moodle
 * course page. The script uses only your current browser session, downloads
 * selected resources locally, and does not send credentials or files elsewhere.
 *
 * Captures:
 * - Moodle File resources and direct pluginfile links
 * - Moodle Folder resources
 * - Moodle Page resources as cleaned HTML
 * - Moodle Book chapters as cleaned HTML
 * - Moodle URL resources as local .url shortcut files
 * - A CSV manifest and export README
 *
 * It does not download streamed lecture video/audio or bypass permissions.
 */

(async () => {
  'use strict';

  const CONFIG = {
    delayMs: 225,
    maxBytes: 2.5 * 1024 * 1024 * 1024,
    fileExtensions: new Set([
      'pdf', 'ppt', 'pptx', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt', 'rtf',
      'zip', '7z', 'rar', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'html',
      'htm', 'json', 'xml', 'ipynb', 'py', 'r', 'm', 'java', 'js', 'ts', 'md',
    ]),
  };

  const UI_PREFIX = 'general-moodle-exporter';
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

  function absoluteUrl(value, base = location.href) {
    try {
      return new URL(value, base).href;
    } catch {
      return null;
    }
  }

  function isSameOrigin(url) {
    try {
      return new URL(url).origin === location.origin;
    } catch {
      return false;
    }
  }

  function pathExtension(url) {
    try {
      const filename = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
      return filename.match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase() || '';
    } catch {
      return '';
    }
  }

  function looksLikeMoodle() {
    const generator = document.querySelector('meta[name="generator"]')?.content || '';
    return /moodle/i.test(generator)
      || /^page-course-view-/.test(document.body?.id || '')
      || Boolean(document.querySelector('.course-content, [data-region="course-content"]'));
  }

  function detectedCourseName() {
    const selectors = [
      '.page-header-headings h1',
      '[data-region="header-content"] h1',
      '#page-header h1',
      'header h1',
      'main h1',
      '.breadcrumb-item:last-child',
    ];

    for (const selector of selectors) {
      const text = normaliseSpace(document.querySelector(selector)?.textContent);
      if (text && !/^(course|dashboard|my courses)$/i.test(text)) return text;
    }

    const title = normaliseSpace(document.title)
      .replace(/\s*[:|–-]\s*(?:Moodle|Dashboard|My courses).*$/i, '')
      .replace(/^Course\s*:\s*/i, '');
    return title || 'Moodle Course';
  }

  function sectionInfo(anchor, orderMap) {
    const section = anchor.closest([
      'li.section',
      'section.course-section',
      '.course-section',
      '[data-for="section"]',
      '[data-sectionid]',
    ].join(', '));

    if (!section) return { title: 'Course General', order: 0 };

    const selectors = [
      '[data-for="section_title"]', '.sectionname', '.section-title',
      '.course-section-header h2', '.course-section-header h3', 'h2', 'h3', 'h4',
    ];

    let title = '';
    for (const selector of selectors) {
      title = normaliseSpace(section.querySelector(selector)?.textContent);
      if (title) break;
    }
    title = title || 'Course Section';

    const key = section.getAttribute('data-sectionid')
      || section.id
      || title.toLowerCase();
    if (!orderMap.has(key)) orderMap.set(key, orderMap.size + 1);
    return { title, order: orderMap.get(key) };
  }

  function resourceTitle(anchor) {
    const raw = anchor.querySelector('.instancename')?.textContent
      || anchor.getAttribute('aria-label')
      || anchor.getAttribute('title')
      || anchor.textContent
      || 'resource';

    return sanitiseSegment(
      normaliseSpace(raw).replace(/\b(File|Folder|Page|Book|URL)\s*$/i, ''),
      'resource',
    );
  }

  function classifyUrl(url) {
    const path = new URL(url, location.href).pathname.toLowerCase();
    if (path.includes('/mod/resource/view.php') || path.includes('/pluginfile.php/')) return 'file';
    if (path.includes('/mod/folder/view.php')) return 'folder';
    if (path.includes('/mod/page/view.php')) return 'page';
    if (path.includes('/mod/book/view.php')) return 'book';
    if (path.includes('/mod/url/view.php')) return 'url';
    if (CONFIG.fileExtensions.has(pathExtension(url))) return 'file';
    return null;
  }

  function collectResources() {
    const scope = document.querySelector('.course-content, [data-region="course-content"]')
      || document.querySelector('#region-main')
      || document.querySelector('main')
      || document.body;

    const seen = new Set();
    const sectionOrder = new Map();
    const resources = [];

    for (const anchor of scope.querySelectorAll('a[href]')) {
      const href = absoluteUrl(anchor.getAttribute('href'));
      if (!href || /^(?:javascript|mailto|tel):/i.test(href)) continue;

      const kind = classifyUrl(href);
      if (!kind) continue;

      const key = href.split('#')[0];
      if (seen.has(key)) continue;
      seen.add(key);

      const section = sectionInfo(anchor, sectionOrder);
      const title = resourceTitle(anchor);
      resources.push({
        order: resources.length + 1,
        href: key,
        kind,
        title,
        section: section.title,
        sectionOrder: section.order,
        sameOrigin: isSameOrigin(key),
        searchText: normaliseSpace(`${section.title} ${title} ${kind} ${anchor.textContent}`),
      });
    }

    return resources;
  }

  function button(label, primary = false) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    Object.assign(element.style, {
      border: primary ? '0' : '1px solid #aaa',
      background: primary ? '#111' : '#f5f5f5',
      color: primary ? '#fff' : '#111',
      borderRadius: '7px',
      padding: '8px 11px',
      fontWeight: primary ? '650' : '400',
      cursor: 'pointer',
    });
    return element;
  }

  function showResourcePicker(resources, initialCourseName) {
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
        width: 'min(980px, 96vw)', maxHeight: '92vh', display: 'flex',
        flexDirection: 'column', background: '#fff', color: '#111',
        borderRadius: '12px', boxShadow: '0 20px 60px rgba(0,0,0,.35)',
        overflow: 'hidden',
      });

      const header = document.createElement('div');
      header.innerHTML = `
        <div style="font-size:20px;font-weight:750;margin-bottom:5px">Moodle course export</div>
        <div style="color:#444">Choose the resources to place in the ZIP. The course name controls the ZIP and root-folder names.</div>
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
      filterLabel.innerHTML = '<div style="font-size:12px;color:#555;margin-bottom:3px">Filter resources</div>';
      const filter = document.createElement('input');
      filter.type = 'search';
      filter.placeholder = 'Search title, section, or type…';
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
      const filesOnly = button('Files and folders only');
      const deselectLinks = button('Deselect URL links');
      controls.append(selectAll, clearAll, filesOnly, deselectLinks);

      const list = document.createElement('div');
      Object.assign(list.style, {
        overflow: 'auto', borderTop: '1px solid #ddd', borderBottom: '1px solid #ddd',
        padding: '8px 20px', flex: '1 1 auto', minHeight: '260px',
      });

      let previousSection = null;
      const entries = resources.map((resource, index) => {
        if (resource.section !== previousSection) {
          previousSection = resource.section;
          const sectionHeading = document.createElement('div');
          sectionHeading.textContent = resource.section;
          Object.assign(sectionHeading.style, {
            fontWeight: '750', marginTop: index ? '15px' : '2px',
            padding: '5px 0', borderBottom: '1px solid #ccc',
          });
          list.appendChild(sectionHeading);
        }

        const label = document.createElement('label');
        label.dataset.search = resource.searchText.toLowerCase();
        Object.assign(label.style, {
          display: 'grid', gridTemplateColumns: '24px 1fr auto', gap: '8px',
          alignItems: 'start', padding: '9px 4px', borderBottom: '1px solid #eee',
          cursor: 'pointer',
        });

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = true;
        checkbox.dataset.index = String(index);
        checkbox.style.marginTop = '3px';

        const details = document.createElement('div');
        details.innerHTML = `
          <div style="font-weight:620">${escapeHtml(resource.title)}</div>
          <div style="font-size:12px;color:#666;margin-top:2px;overflow-wrap:anywhere">${escapeHtml(resource.href)}</div>
        `;

        const type = document.createElement('span');
        type.textContent = resource.kind.toUpperCase();
        Object.assign(type.style, {
          fontSize: '11px', color: '#444', background: '#eee', borderRadius: '99px',
          padding: '2px 7px', marginTop: '1px',
        });

        label.append(checkbox, details, type);
        list.appendChild(label);
        return { resource, label, checkbox };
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
      const start = button('Export selected resources', true);
      actions.append(cancel, start);
      footer.append(count, actions);

      const updateCount = () => {
        const selectedCount = entries.filter(({ checkbox }) => checkbox.checked).length;
        count.textContent = `${selectedCount} of ${resources.length} resources selected`;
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
        entries.forEach(({ checkbox }) => { checkbox.checked = true; });
        updateCount();
      });
      clearAll.addEventListener('click', () => {
        entries.forEach(({ checkbox }) => { checkbox.checked = false; });
        updateCount();
      });
      filesOnly.addEventListener('click', () => {
        entries.forEach(({ checkbox, resource }) => {
          checkbox.checked = resource.kind === 'file' || resource.kind === 'folder';
        });
        updateCount();
      });
      deselectLinks.addEventListener('click', () => {
        entries.forEach(({ checkbox, resource }) => {
          if (resource.kind === 'url') checkbox.checked = false;
        });
        updateCount();
      });
      list.addEventListener('change', updateCount);
      cancel.addEventListener('click', () => {
        overlay.remove();
        resolve(null);
      });
      start.addEventListener('click', () => {
        const selected = entries.filter(({ checkbox }) => checkbox.checked).map(({ resource }) => resource);
        const courseName = normaliseSpace(courseInput.value) || initialCourseName || 'Moodle Course';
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
    title.textContent = `${courseName} Moodle export`;
    Object.assign(title.style, { fontWeight: '750', fontSize: '15px' });
    const summary = document.createElement('div');
    summary.textContent = `Preparing ${total} resource${total === 1 ? '' : 's'}…`;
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
    const stop = button('Stop after current resource');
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
        console[type === 'error' ? 'error' : type === 'warn' ? 'warn' : 'log'](`[Moodle export] ${message}`);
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

  async function authenticatedFetch(url) {
    const response = await fetch(url, {
      credentials: 'include', redirect: 'follow', cache: 'no-store',
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    return response;
  }

  function filenameFromDisposition(disposition) {
    if (!disposition) return null;
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    if (encoded) {
      try {
        return decodeURIComponent(encoded.replace(/^"|"$/g, ''));
      } catch {
        // Fall through to the plain filename form.
      }
    }
    return (disposition.match(/filename="([^"]+)"/i)?.[1]
      || disposition.match(/filename=([^;]+)/i)?.[1]
      || '').trim().replace(/^"|"$/g, '') || null;
  }

  function filenameFromResponse(response, fallbackTitle) {
    const disposition = filenameFromDisposition(response.headers.get('content-disposition'));
    if (disposition) return sanitiseSegment(disposition, `${fallbackTitle}.bin`);

    try {
      const name = decodeURIComponent(new URL(response.url).pathname.split('/').filter(Boolean).pop() || '');
      if (name.includes('.')) return sanitiseSegment(name, `${fallbackTitle}.bin`);
    } catch {
      // Use content type below.
    }

    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const extensions = {
      'application/pdf': 'pdf',
      'application/vnd.ms-powerpoint': 'ppt',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
      'application/msword': 'doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
      'application/vnd.ms-excel': 'xls',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
      'text/csv': 'csv', 'text/plain': 'txt', 'text/html': 'html',
      'application/zip': 'zip', 'application/json': 'json',
      'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
      'image/webp': 'webp', 'image/svg+xml': 'svg',
    };
    return `${sanitiseSegment(fallbackTitle)}.${extensions[type] || 'bin'}`;
  }

  function embeddedFileUrls(html, baseUrl) {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const urls = new Set();
    const selectors = [
      'a[href*="/pluginfile.php/"]', 'iframe[src*="/pluginfile.php/"]',
      'object[data*="/pluginfile.php/"]', 'embed[src*="/pluginfile.php/"]',
      'source[src*="/pluginfile.php/"]',
    ];
    for (const selector of selectors) {
      for (const element of parsed.querySelectorAll(selector)) {
        const value = element.getAttribute('href') || element.getAttribute('src') || element.getAttribute('data');
        const url = absoluteUrl(value, baseUrl);
        if (url) urls.add(url);
      }
    }

    const refresh = parsed.querySelector('meta[http-equiv="refresh" i]')?.getAttribute('content') || '';
    const refreshUrl = refresh.match(/url\s*=\s*['"]?([^'"]+)/i)?.[1];
    if (refreshUrl) {
      const url = absoluteUrl(refreshUrl, baseUrl);
      if (url) urls.add(url);
    }

    for (const pattern of [
      /(?:window\.)?location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i,
      /location\.replace\(\s*['"]([^'"]+)['"]\s*\)/i,
    ]) {
      const value = html.match(pattern)?.[1];
      const url = value ? absoluteUrl(value, baseUrl) : null;
      if (url) urls.add(url);
    }
    return [...urls];
  }

  function cleanedPageHtml(html, sourceUrl, title, preferredSelector = '') {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const main = (preferredSelector && parsed.querySelector(preferredSelector))
      || parsed.querySelector('.book_content, [role="main"], #region-main, main')
      || parsed.body;

    for (const selector of [
      'script', 'style', 'nav', 'header', 'footer', 'form', '.secondary-navigation',
      '.drawer', '.breadcrumb', '.activity-navigation', '.btn',
      '[aria-label="Block drawer"]', '.book_toc', '.book_chapter_title + .dimmed_text',
    ]) {
      main.querySelectorAll(selector).forEach((element) => element.remove());
    }

    main.querySelectorAll('[href], [src]').forEach((element) => {
      for (const attribute of ['href', 'src']) {
        const value = element.getAttribute(attribute);
        const url = value ? absoluteUrl(value, sourceUrl) : null;
        if (url) element.setAttribute(attribute, url);
      }
    });

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;max-width:1000px;margin:40px auto;padding:0 24px;color:#111}
img,video{max-width:100%;height:auto} table{border-collapse:collapse;max-width:100%}
td,th{border:1px solid #bbb;padding:6px} pre{white-space:pre-wrap}.source{font-size:13px;color:#555;margin-bottom:24px;overflow-wrap:anywhere}
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<div class="source">Source: ${escapeHtml(sourceUrl)}</div>
${main.innerHTML}
</body>
</html>`;
  }

  async function fetchFileResource(url, title) {
    let response = await authenticatedFetch(url);
    let type = (response.headers.get('content-type') || '').toLowerCase();

    if (type.includes('text/html')) {
      let html = await response.text();
      const candidate = embeddedFileUrls(html, response.url)[0];
      if (candidate) {
        response = await authenticatedFetch(candidate);
        type = (response.headers.get('content-type') || '').toLowerCase();
        if (!type.includes('text/html')) {
          return {
            name: filenameFromResponse(response, title),
            bytes: new Uint8Array(await response.arrayBuffer()),
            finalUrl: response.url,
          };
        }
        html = await response.text();
      }
      return {
        name: `${sanitiseSegment(title)}.html`,
        bytes: encoder.encode(cleanedPageHtml(html, response.url, title)),
        finalUrl: response.url,
      };
    }

    return {
      name: filenameFromResponse(response, title),
      bytes: new Uint8Array(await response.arrayBuffer()),
      finalUrl: response.url,
    };
  }

  async function fetchHtmlResource(url, title, preferredSelector = '') {
    const response = await authenticatedFetch(url);
    const html = await response.text();
    return {
      name: `${sanitiseSegment(title)}.html`,
      bytes: encoder.encode(cleanedPageHtml(html, response.url, title, preferredSelector)),
      finalUrl: response.url,
      html,
    };
  }

  async function folderEntries(item) {
    const response = await authenticatedFetch(item.href);
    const html = await response.text();
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const seen = new Set();
    const entries = [];

    for (const anchor of parsed.querySelectorAll('a[href*="/pluginfile.php/"]')) {
      const url = absoluteUrl(anchor.getAttribute('href'), response.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      entries.push({
        url,
        title: sanitiseSegment(anchor.textContent || anchor.getAttribute('title') || 'folder_file'),
      });
    }

    if (entries.length) return entries;

    const zipUrl = [...parsed.querySelectorAll('a[href]')]
      .map((anchor) => absoluteUrl(anchor.getAttribute('href'), response.url))
      .find((url) => url?.includes('/mod/folder/download_folder.php'));
    return zipUrl ? [{ url: zipUrl, title: `${item.title}.zip` }] : [];
  }

  async function bookChapters(item) {
    const firstResponse = await authenticatedFetch(item.href);
    const firstHtml = await firstResponse.text();
    const parsed = new DOMParser().parseFromString(firstHtml, 'text/html');
    const moduleId = new URL(firstResponse.url).searchParams.get('id')
      || new URL(item.href).searchParams.get('id');
    const chapters = [];
    const seen = new Set();

    const addChapter = (url, title) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      chapters.push({ url, title: sanitiseSegment(title || `Chapter ${chapters.length + 1}`) });
    };

    addChapter(firstResponse.url, item.title);
    for (const anchor of parsed.querySelectorAll('a[href*="/mod/book/view.php"]')) {
      const url = absoluteUrl(anchor.getAttribute('href'), firstResponse.url);
      if (!url) continue;
      const id = new URL(url).searchParams.get('id');
      if (moduleId && id && id !== moduleId) continue;
      addChapter(url, anchor.textContent);
    }

    return chapters;
  }

  async function resolveUrlResource(item) {
    let finalUrl = item.href;
    try {
      const response = await authenticatedFetch(item.href);
      finalUrl = response.url || finalUrl;
      if (isSameOrigin(finalUrl)) {
        const html = await response.text();
        const parsed = new DOMParser().parseFromString(html, 'text/html');
        const candidates = [
          parsed.querySelector('.urlworkaround a[href]'),
          ...parsed.querySelectorAll('main a[href], [role="main"] a[href], #region-main a[href]'),
        ].filter(Boolean);
        const external = candidates
          .map((anchor) => absoluteUrl(anchor.getAttribute('href'), response.url))
          .find((url) => url && !isSameOrigin(url));
        if (external) finalUrl = external;
      }
    } catch {
      // Keep the Moodle URL when the redirect cannot be inspected because of CORS.
    }
    return finalUrl;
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

  if (!looksLikeMoodle()) {
    alert('Open a Moodle course page, wait for it to finish loading, and run this snippet there.');
    return;
  }

  const resources = collectResources();
  if (!resources.length) {
    alert('No supported Moodle resources were found. Expand/click “Open all” if your course hides sections, wait for loading to finish, then run the snippet again.');
    return;
  }

  const choice = await showResourcePicker(resources, detectedCourseName());
  if (!choice?.selected.length) return;

  const courseName = choice.courseName;
  const safeCourseName = sanitiseSegment(courseName, 'Moodle_Course', 100);
  const rootFolder = `${safeCourseName}_Moodle_Export`;
  const zipName = `${rootFolder}.zip`;
  const progress = createProgressPanel(choice.selected.length, courseName);
  progress.log(`Found ${resources.length} supported resources; ${choice.selected.length} selected.`);

  const outputFiles = [];
  const usedPaths = new Set();
  const manifest = [];
  let totalBytes = 0;
  let downloadedEntries = 0;
  let completedResources = 0;
  let stoppedAt = choice.selected.length;

  const addFile = (path, bytes) => {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    totalBytes += data.byteLength;
    if (totalBytes > CONFIG.maxBytes) {
      throw new Error('The selected export exceeded the conservative 2.5 GB in-browser ZIP limit. Export fewer sections at a time.');
    }
    const archivePath = uniquePath(path, usedPaths);
    outputFiles.push({ path: archivePath, bytes: data });
    downloadedEntries += 1;
    return archivePath;
  };

  for (let index = 0; index < choice.selected.length; index += 1) {
    if (stopRequested) {
      stoppedAt = index;
      progress.log('Stopped before the remaining resources were processed.', 'warn');
      break;
    }

    const item = choice.selected[index];
    const number = String(item.order).padStart(3, '0');
    const sectionFolder = `${String(item.sectionOrder).padStart(2, '0')}_${sanitiseSegment(item.section)}`;
    const baseFolder = `${rootFolder}/${sectionFolder}`;
    const baseManifest = {
      order: item.order,
      section: item.section,
      title: item.title,
      type: item.kind,
      status: '',
      archive_path: '',
      source_url: item.href,
      final_url: '',
      notes: '',
    };

    progress.update(index, `Processing ${index + 1} of ${choice.selected.length}: ${item.title}`);
    progress.log(`[${index + 1}/${choice.selected.length}] ${item.section} — ${item.title}`);

    try {
      if (item.kind === 'file') {
        const fetched = await fetchFileResource(item.href, item.title);
        const path = addFile(`${baseFolder}/${number}_${sanitiseSegment(fetched.name)}`, fetched.bytes);
        manifest.push({ ...baseManifest, status: 'downloaded', archive_path: path, final_url: fetched.finalUrl });
      } else if (item.kind === 'page') {
        const fetched = await fetchHtmlResource(item.href, item.title);
        const path = addFile(`${baseFolder}/${number}_${sanitiseSegment(fetched.name)}`, fetched.bytes);
        manifest.push({ ...baseManifest, status: 'downloaded', archive_path: path, final_url: fetched.finalUrl });
      } else if (item.kind === 'folder') {
        const entries = await folderEntries(item);
        if (!entries.length) {
          manifest.push({ ...baseManifest, status: 'empty_or_unreadable' });
        }
        for (const entry of entries) {
          const fetched = await fetchFileResource(entry.url, entry.title || item.title);
          const path = addFile(
            `${baseFolder}/${number}_${sanitiseSegment(item.title)}/${sanitiseSegment(fetched.name)}`,
            fetched.bytes,
          );
          manifest.push({
            ...baseManifest,
            title: `${item.title} / ${entry.title}`,
            status: 'downloaded',
            archive_path: path,
            final_url: fetched.finalUrl,
          });
          await sleep(CONFIG.delayMs);
        }
      } else if (item.kind === 'book') {
        const chapters = await bookChapters(item);
        for (let chapterIndex = 0; chapterIndex < chapters.length; chapterIndex += 1) {
          const chapter = chapters[chapterIndex];
          const fetched = await fetchHtmlResource(chapter.url, chapter.title, '.book_content');
          const chapterName = `${String(chapterIndex + 1).padStart(2, '0')}_${sanitiseSegment(chapter.title)}.html`;
          const path = addFile(
            `${baseFolder}/${number}_${sanitiseSegment(item.title)}/${chapterName}`,
            fetched.bytes,
          );
          manifest.push({
            ...baseManifest,
            title: `${item.title} / ${chapter.title}`,
            status: 'downloaded',
            archive_path: path,
            final_url: fetched.finalUrl,
          });
          await sleep(CONFIG.delayMs);
        }
      } else if (item.kind === 'url') {
        const finalUrl = await resolveUrlResource(item);
        const shortcut = `[InternetShortcut]\r\nURL=${finalUrl}\r\n`;
        const path = addFile(`${baseFolder}/${number}_${sanitiseSegment(item.title)}.url`, encoder.encode(shortcut));
        manifest.push({
          ...baseManifest,
          status: 'saved_as_link',
          archive_path: path,
          final_url: finalUrl,
          notes: 'External content was not downloaded; this shortcut opens the linked resource.',
        });
      }
      completedResources += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      manifest.push({ ...baseManifest, status: 'failed', notes: message });
      progress.log(`${item.title}: ${message}`, 'error');
    }

    progress.update(index + 1, `${index + 1} of ${choice.selected.length} processed`);
    await sleep(CONFIG.delayMs);
  }

  for (let index = stoppedAt; index < choice.selected.length; index += 1) {
    const item = choice.selected[index];
    manifest.push({
      order: item.order,
      section: item.section,
      title: item.title,
      type: item.kind,
      status: 'not_processed_after_stop',
      archive_path: '',
      source_url: item.href,
      final_url: '',
      notes: '',
    });
  }

  const headers = [
    'order', 'section', 'title', 'type', 'status', 'archive_path',
    'source_url', 'final_url', 'notes',
  ];
  const manifestCsv = [
    headers.join(','),
    ...manifest.map((row) => headers.map((key) => csvCell(row[key])).join(',')),
  ].join('\r\n');
  addFile(`${rootFolder}/00_RESOURCE_MANIFEST.csv`, encoder.encode(manifestCsv));

  const failedCount = manifest.filter((row) => row.status === 'failed').length;
  const linkCount = manifest.filter((row) => row.status === 'saved_as_link').length;
  const readme = [
    `${courseName} Moodle export`,
    '',
    `Created: ${new Date().toISOString()}`,
    `Course page: ${location.href}`,
    `Selected resources: ${choice.selected.length}`,
    `Resources processed: ${completedResources}`,
    `Archive entries downloaded/saved: ${downloadedEntries}`,
    `URL shortcuts: ${linkCount}`,
    `Failed resources: ${failedCount}`,
    `Approximate uncompressed size: ${(totalBytes / 1024 / 1024).toFixed(1)} MB`,
    '',
    'Contents:',
    '- Course resources are grouped by their Moodle section.',
    '- Moodle Pages and Book chapters are saved as cleaned standalone HTML.',
    '- Moodle URL resources are saved as .url shortcut files; external content is not copied.',
    '- 00_RESOURCE_MANIFEST.csv records every selected item, source URL, archive path, and failure.',
    '',
    'Important:',
    '- This exporter used only the permissions of the currently signed-in browser session.',
    '- Streamed lecture video/audio is intentionally not downloaded.',
    '- The ZIP format is produced locally without loading a third-party library.',
    '- Very large courses may exceed browser memory; export a few sections at a time if needed.',
    '',
  ].join('\n');
  addFile(`${rootFolder}/00_README.txt`, encoder.encode(readme));

  progress.log(`Building ${zipName} from ${(totalBytes / 1024 / 1024).toFixed(1)} MB of uncompressed data…`);
  const zip = createZip(outputFiles);
  downloadBlob(zip, zipName);
  progress.done(`Finished: ${completedResources} resource${completedResources === 1 ? '' : 's'} processed; ${failedCount} failed.`);
  progress.log(`Chrome/Edge should now download “${zipName}”.`);
})();
