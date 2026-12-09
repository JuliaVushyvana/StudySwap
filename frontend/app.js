// Логіка сторінок StudySwap.
// Спільне для всіх: шапка з акаунтом і роллю, /health, degraded mode, журнал запитів.
// index.html — пошук і таблиця; add.html — додавання матеріалу; material.html — сторінка матеріалу.
// Що дозволено кожній ролі (гість / користувач / адмін) — lib/permissions.js.

(function () {
  'use strict';

  // Локально (file://, Nginx на :8080) API окремо на :3000; коли сторінки віддає сам API (Render) — той самий домен
  const API_URL = ['localhost', '127.0.0.1', ''].includes(location.hostname) && location.port !== '3000' ? 'http://localhost:3000' : '';
  const HEALTH_TIMEOUT_MS = 1000; // якщо /health довше 1 с — AbortController відміняє запит
  const RETRY = { retries: 2, baseDelayMs: 300, timeoutMs: 3500, jitter: true };

  const { fetchWithResilience, readError } = window.StudyHttp;
  const { getOrReuseKey, forgetKey } = window.StudyIdem;
  const Session = window.StudySession;
  const Access = window.StudyAccess;
  const P = Access.Permission;
  const $ = (id) => document.getElementById(id);
  const page = document.body.dataset.page;

  // ---------- Журнал запитів: лише в консоль браузера (F12), на сторінці не показується ----------
  function log(text, kind = '') {
    const method = kind === 'bad' ? 'warn' : 'debug';
    console[method](`[StudySwap] ${text}`);
  }

  const attemptLogger = (label) => ({ attempt, status, error, waitMs, requestId }) => {
    const rid = requestId.slice(0, 8);
    const what = error || `HTTP ${status}`;
    const kind = error || status >= 500 || status === 429 ? (waitMs ? 'warn' : 'bad') : 'ok';
    const next = waitMs ? ` → повтор через ${waitMs} мс` : '';
    log(`${label} спроба ${attempt + 1}: ${what} [rid ${rid}]${next}`, kind);
  };

  // ---------- /health і degraded mode ----------
  // Стан сервера на сторінці не показуємо: /health потрібен лише для виходу з degraded mode
  function setHealth(ok, text) {
    log(text, ok ? 'ok' : 'bad');
  }

  async function checkHealth() {
    try {
      const res = await fetchWithResilience(`${API_URL}/health`, {
        retry: { retries: 0, timeoutMs: HEALTH_TIMEOUT_MS },
        onAttempt: attemptLogger('GET /health'),
      });
      const text = await res.text();
      let ok = res.ok && text.trim() === 'ok';
      try { ok = res.ok && JSON.parse(text).status === 'ok'; } catch (_) { /* не JSON */ }
      setHealth(ok, ok ? 'Сервер: ok' : `Сервер: HTTP ${res.status}`);
      return ok;
    } catch (e) {
      setHealth(false, `Сервер: ${e.message}`);
      return false;
    }
  }

  let countdown = null;
  let wasDegraded = false;
  const degraded = window.StudyDegraded.createDegradedMode({
    threshold: 3,
    cooldownMs: 10000,
    probe: checkHealth,
    onChange({ degraded: on, untilTs }) {
      if (on === wasDegraded && !on) return;
      document.querySelectorAll('[data-api]').forEach((b) => { b.disabled = on; });
      $('banner').classList.toggle('show', on);
      clearInterval(countdown);
      if (on) {
        if (!wasDegraded) {
          log('DEGRADED MODE: 3 збої поспіль, кнопки вимкнено', 'bad');
          setHealth(false, 'Сервер: збої');
        }
        wasDegraded = true;
        const tick = () => {
          const s = Math.max(0, Math.ceil((untilTs - Date.now()) / 1000));
          $('bannerText').textContent = `Сервер перевантажено або недоступний. Кнопки вимкнено, перевірка через ${s} с.`;
        };
        tick();
        countdown = setInterval(tick, 500);
      } else {
        wasDegraded = false;
        log('Сервер знову доступний, звичайний режим', 'ok');
      }
    },
  });

  // ---------- Акаунт і рівень доступу ----------
  let session = Session.load();
  const currentUser = () => (session ? session.user : null);
  const authHeaders = () => (session ? { Authorization: `Bearer ${session.token}` } : {});

  // Гостя ведемо на вхід і після входу повертаємо туди, де він був
  const loginUrl = () => `auth.html?next=${encodeURIComponent(location.pathname.split('/').pop() + location.search)}#login`;

  function renderSession() {
    const user = currentUser();
    $('guestLinks').hidden = Boolean(user);
    $('account').hidden = !user;
    document.body.dataset.role = Access.roleOf(user);
    if (user) {
      $('accountName').textContent = user.nickname;
      $('accountAvatar').textContent = user.nickname.charAt(0).toUpperCase();
      $('accountRole').textContent = Access.label(user);
      $('accountRole').className = `role-badge role-${Access.roleOf(user)}`;
    }
    renderBell();
  }

  function dropSession() {
    Session.clear();
    session = null;
    renderSession();
  }

  $('logoutBtn').addEventListener('click', async () => {
    try {
      const res = await callApi('POST /auth/logout', `${API_URL}/auth/logout`, { method: 'POST', headers: authHeaders() });
      if (res.status !== 204 && res.status !== 401) throw await readError(res);
    } catch (e) {
      log(`Вихід: сервер не підтвердив (${e.message || e.code})`, 'warn');
    }
    dropSession();
    log('Вихід з акаунта', 'ok');
    if (page !== 'home' && page !== 'search') location.href = 'index.html';
    else loadMaterials();
  });

  // ---------- Сповіщення: дзвіночок у шапці (business_doc №16) ----------
  // Лічильник оновлюється при відкритті сторінки й раз на хвилину; список — при натисканні на дзвіночок.
  // Прочитаним сповіщення стає після кліку по ньому або «Позначити всі».
  const NOTIF_POLL_MS = 60_000;
  let notifTimer = null;
  const hasBell = () => Boolean($('bellBtn')); // на auth.html дзвіночка немає

  const relativeTime = (() => {
    const rtf = new Intl.RelativeTimeFormat('uk', { numeric: 'auto' });
    const steps = [[60, 'second'], [60, 'minute'], [24, 'hour'], [7, 'day']];
    return (iso) => {
      let value = (new Date(iso) - Date.now()) / 1000;
      for (const [size, unit] of steps) {
        if (Math.abs(value) < size) return unit === 'second' ? 'щойно' : rtf.format(Math.round(value), unit);
        value /= size;
      }
      return formatDate(iso);
    };
  })();

  function showUnread(count) {
    $('bellCount').hidden = count === 0;
    $('bellCount').textContent = count > 99 ? '99+' : String(count);
    $('bellBtn').setAttribute('aria-label', count ? `Сповіщення: непрочитаних ${count}` : 'Сповіщення');
    $('notifReadAll').disabled = count === 0;
  }

  function renderNotification(n) {
    const li = document.createElement('li');
    const btn = Object.assign(document.createElement('button'), { type: 'button', className: `notif-item${n.read ? '' : ' unread'}` });
    const dot = Object.assign(document.createElement('span'), { className: 'notif-dot' });
    dot.setAttribute('aria-hidden', 'true');
    const text = Object.assign(document.createElement('span'), { textContent: n.message });
    text.append(Object.assign(document.createElement('span'), { className: 'notif-time', textContent: relativeTime(n.createdAt) }));
    btn.append(dot, text);
    btn.onclick = () => openNotification(n);
    li.append(btn);
    return li;
  }

  async function refreshNotifications({ renderList = false } = {}) {
    if (!hasBell() || !Access.can(currentUser(), P.NOTIFICATION_READ)) return;
    try {
      const res = await callApi('GET /notifications', `${API_URL}/notifications`, { headers: authHeaders() });
      if (!res.ok) {
        if (renderList) $('notifError').textContent = res.status === 401 ? '' : `Не вдалося завантажити: ${describeError(await readError(res))}`;
        return;
      }
      const { items, unread } = await res.json();
      showUnread(unread);
      if (renderList) {
        $('notifError').textContent = '';
        $('notifList').replaceChildren(...items.map(renderNotification));
        $('notifEmpty').hidden = items.length > 0;
      }
    } catch (e) {
      if (renderList) $('notifError').textContent = `Не вдалося завантажити: ${e.message}`;
    }
  }

  // Клік по сповіщенню: позначити прочитаним і перейти до матеріалу (link — шлях API /materials/:id)
  async function openNotification(n) {
    if (!n.read) {
      try {
        await callApi(`POST /notifications/${n.id}/read`, `${API_URL}/notifications/${n.id}/read`, { method: 'POST', headers: authHeaders() });
      } catch (e) {
        log(`Сповіщення ${n.id} не позначено прочитаним: ${e.message}`, 'warn');
      }
    }
    const materialId = /^\/materials\/(\d+)$/.exec(n.link || '');
    if (materialId) location.href = `material.html?id=${materialId[1]}#commentsCard`;
    else refreshNotifications({ renderList: true });
  }

  function setPanelOpen(open) {
    $('notifPanel').hidden = !open;
    $('bellBtn').setAttribute('aria-expanded', String(open));
    if (open) refreshNotifications({ renderList: true });
  }

  function renderBell() {
    if (!hasBell()) return;
    const allowed = Access.can(currentUser(), P.NOTIFICATION_READ);
    $('bellBtn').hidden = !allowed;
    clearInterval(notifTimer);
    if (!allowed) { setPanelOpen(false); showUnread(0); return; }
    refreshNotifications();
    notifTimer = setInterval(() => { if (!document.hidden) refreshNotifications(); }, NOTIF_POLL_MS);
  }

  if (hasBell()) {
    $('bellBtn').addEventListener('click', () => setPanelOpen($('notifPanel').hidden));
    $('notifReadAll').addEventListener('click', async () => {
      $('notifReadAll').disabled = true;
      try {
        const res = await callApi('POST /notifications/read-all', `${API_URL}/notifications/read-all`, { method: 'POST', headers: authHeaders() });
        if (res.status !== 204 && res.status !== 401) $('notifError').textContent = `Не вдалося: ${describeError(await readError(res))}`;
      } catch (e) {
        $('notifError').textContent = `Не вдалося: ${e.message}`;
      }
      refreshNotifications({ renderList: true });
    });
    // Закривається кліком поза вікном або Esc
    document.addEventListener('click', (e) => {
      if (!$('notifPanel').hidden && !e.target.closest('.bell-wrap')) setPanelOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('notifPanel').hidden) { setPanelOpen(false); $('bellBtn').focus(); }
    });
  }

  // ---------- Запити до API ----------
  async function callApi(label, url, opts = {}) {
    try {
      const res = await fetchWithResilience(url, { retry: RETRY, onAttempt: attemptLogger(label), ...opts });
      if (res.status >= 500 || res.status === 429) degraded.failure();
      else degraded.success();
      // Токен прострочено або відкликано — сесія більше не дійсна
      if (res.status === 401 && session && opts.headers && opts.headers.Authorization) {
        dropSession();
        log('Сесія завершилась — потрібно увійти знову', 'warn');
      }
      return res;
    } catch (e) {
      degraded.failure();
      throw e;
    }
  }

  const describeError = (e) => {
    const parts = [e.error];
    if (e.code) parts.push(e.code);
    if (e.details) parts.push(e.details.map((d) => `${d.field}: ${d.message}`).join('; '));
    return `${parts.join(' · ')} (requestId: ${e.requestId || 'немає'})`;
  };

  async function deleteMaterial(m) {
    if (!window.confirm(`Видалити «${m.title}»?`)) return false;
    const res = await callApi(`DELETE /materials/${m.id}`, `${API_URL}/materials/${m.id}`, { method: 'DELETE', headers: authHeaders() });
    if (res.status === 204) { log(`Матеріал #${m.id} видалено`, 'ok'); return true; }
    const err = await readError(res);
    window.alert(res.status === 403 ? 'Недостатньо прав: видаляти можна лише свої матеріали' : describeError(err));
    return false;
  }

  // ---------- Головна: пошук і таблиця ----------
  const cell = (text, cls) => {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    return td;
  };
  const formatDate = (iso) => (iso ? new Date(iso).toLocaleDateString('uk-UA') : '—');

  // Сторінку матеріалу бачать усі; файл на ній — лише після входу
  function titleCell(m) {
    const td = cell('', 'title');
    td.appendChild(Object.assign(document.createElement('a'), { href: `material.html?id=${m.id}`, textContent: m.title }));
    return td;
  }

  function actionsCell(m) {
    const td = cell('', 'actions');
    if (Access.canManageMaterial(currentUser(), m, 'delete')) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-danger btn-xs';
      btn.textContent = 'Видалити';
      btn.dataset.api = '';
      btn.addEventListener('click', async () => { if (await deleteMaterial(m)) loadMaterials(); });
      td.appendChild(btn);
    }
    return td;
  }

  function renderRows(items) {
    const tbody = $('list');
    tbody.innerHTML = '';
    if (items.length === 0) {
      const tr = document.createElement('tr');
      tr.className = 'empty';
      const td = cell('Нічого не знайдено');
      td.colSpan = 8;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    items.forEach((m) => {
      const tr = document.createElement('tr');
      const chip = Object.assign(document.createElement('span'), { className: 'chip', textContent: m.type });
      const typeTd = cell('');
      typeTd.appendChild(chip);
      tr.append(
        titleCell(m), cell(m.subject), cell(String(m.course)), cell(m.university || '—'),
        typeTd, cell(m.authorNickname || '—'), cell(formatDate(m.createdAt)), actionsCell(m),
      );
      tbody.appendChild(tr);
    });
  }

  // 1 матеріал, 2 матеріали, 5 матеріалів
  function plural(n, [one, few, many]) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
  }
  const MATERIAL_FORMS = ['матеріал', 'матеріали', 'матеріалів'];

  // ---------- Головна: перший екран (стос карток) ----------
  const formatOf = (m) => (m.file && m.file.format ? m.file.format : m.file.fileName.split('.').pop()).toLowerCase();

  function renderHeroCards(items) {
    $('heroCards').querySelectorAll('.hero-card').forEach((c) => c.remove());
    items.slice(0, 3).forEach((m, i) => {
      const card = Object.assign(document.createElement('a'), { className: `hero-card hero-card-${i + 1}`, href: `material.html?id=${m.id}` });
      card.append(
        Object.assign(document.createElement('span'), { className: 'hero-card-format', textContent: formatOf(m).toUpperCase() }),
        Object.assign(document.createElement('strong'), { className: 'hero-card-title', textContent: m.title }),
        Object.assign(document.createElement('span'), { className: 'hero-card-meta', textContent: `${m.subject} · ${m.course} курс` }),
        Object.assign(document.createElement('span'), { className: 'hero-card-author', textContent: m.authorNickname || '' }),
      );
      $('heroCards').appendChild(card);
    });
  }

  // Запит пошуку з адреси: search.html?q=...
  const searchQuery = () => (new URLSearchParams(location.search).get('q') || '').trim();

  // Головна — нові матеріали без фільтра; сторінка пошуку — результати за запитом
  async function loadMaterials() {
    if (!$('list')) return;
    $('listError').textContent = '';
    const q = page === 'search' ? searchQuery() : '';
    const url = `${API_URL}/materials${q ? `?q=${encodeURIComponent(q)}` : ''}`;
    try {
      const res = await callApi(`GET /materials${q ? `?q=${q}` : ''}`, url);
      if (!res.ok) {
        $('listError').textContent = `Не вдалося завантажити: ${describeError(await readError(res))}`;
        return;
      }
      const { items, total } = await res.json();
      renderRows(items);
      if (page === 'search') renderSearchSummary(q, items.length, total);
      if (page === 'home') renderHeroCards(items);
    } catch (e) {
      $('listError').textContent = `Не вдалося завантажити: ${e.message} (requestId: ${e.requestId})`;
    }
  }

  // ---------- Сторінка пошуку ----------

  function renderSearchSummary(q, shown, total) {
    const empty = total === 0 && Boolean(q);
    $('searchTitle').textContent = q ? `Результати пошуку «${q}»` : 'Усі матеріали';
    $('resultsTable').hidden = empty;
    $('noResults').hidden = !empty;
    $('noResultsQuery').textContent = q;
    let summary = empty ? '' : `Знайдено ${total} ${plural(total, MATERIAL_FORMS)}`;
    if (shown < total) summary += ` · показано перші ${shown}`;
    $('searchSummary').textContent = summary;
  }

  if (page === 'search') {
    const q = searchQuery();
    $('searchInput').value = q;
    document.title = q ? `«${q}» · Пошук · StudySwap` : 'Усі матеріали · StudySwap';
  }

  // ---------- Сторінка «Додати матеріал» ----------
  function showResult(text, ok) {
    $('createResult').textContent = text;
    $('createResult').className = `result ${ok ? 'ok' : 'bad'}`;
  }

  function readForm() {
    const f = new FormData($('createForm'));
    const payload = {
      title: f.get('title').trim(),
      subject: f.get('subject').trim(),
      university: f.get('university').trim(),
      course: Number(f.get('course')),
      type: f.get('type'),
    };
    const description = f.get('description').trim();
    if (description) payload.description = description;
    return payload;
  }

  const postMaterial = (payload, idempotencyKey) => callApi('POST /materials', `${API_URL}/materials`, {
    method: 'POST', headers: authHeaders(), body: JSON.stringify(payload), idempotencyKey,
  });

  function renderAddPage() {
    const allowed = Access.can(currentUser(), P.MATERIAL_CREATE);
    $('createCard').hidden = !allowed;
    $('lockedCard').hidden = allowed;
    if (!allowed) $('lockedLogin').href = loginUrl();
  }

  // ---------- Файл: вибір, перевірка, завантаження (POST /files) ----------
  const MB = 1024 * 1024;
  // Ті самі ліміти, що на сервері (business_doc.md, вимога №9) — щоб не вантажити зайве
  const FORMAT_LIMITS = {
    pdf: 50, doc: 20, docx: 20, txt: 20, ppt: 50, pptx: 50, zip: 50, mp3: 30, wav: 30, mp4: 100,
  };
  const UPLOAD_RETRY = { retries: 1, baseDelayMs: 500, timeoutMs: 120000, jitter: true }; // великі файли вантажаться довше

  // selected — обраний файл; uploaded — результат POST /files для нього (щоб не вантажити вдруге при повторі)
  let selected = null;
  let uploaded = null;

  function checkFile(file) {
    const ext = file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
    const limit = FORMAT_LIMITS[ext];
    if (!limit) return `Формат${ext ? ` .${ext}` : ''} не підтримується. Можна: ${Object.keys(FORMAT_LIMITS).join(', ')}`;
    if (file.size > limit * MB) return `Файл .${ext} має бути не більший за ${limit} МБ`;
    if (!file.size) return 'Файл порожній';
    return null;
  }

  const formatSize = (bytes) => (bytes >= MB ? `${(bytes / MB).toFixed(1)} МБ` : `${Math.max(1, Math.round(bytes / 1024))} КБ`);

  function selectFile(file) {
    const zone = $('dropzone');
    if (!file) return;
    const problem = checkFile(file);
    zone.classList.toggle('has-file', !problem);
    zone.classList.toggle('has-error', Boolean(problem));
    if (problem) {
      selected = null;
      $('dzTitle').textContent = file.name;
      $('dzHint').textContent = problem;
      return;
    }
    selected = file;
    uploaded = null;
    $('dzTitle').textContent = `📄 ${file.name}`;
    $('dzHint').textContent = `${formatSize(file.size)} · натисніть, щоб замінити`;
  }

  function resetFile() {
    selected = null;
    uploaded = null;
    $('fileInput').value = '';
    $('dropzone').classList.remove('has-file', 'has-error');
    $('dzTitle').innerHTML = 'Перетягни файл сюди або <u>обери на пристрої</u>';
    $('dzHint').textContent = 'PDF, Word, TXT, PowerPoint, ZIP до 20–50 МБ · аудіо до 30 МБ · відео до 100 МБ';
  }

  async function uploadFile(file) {
    const res = await callApi('POST /files', `${API_URL}/files`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
      body: file,
      retry: UPLOAD_RETRY,
    });
    if (res.status !== 201) throw Object.assign(await readError(res), { status: res.status });
    return res.json();
  }

  function setupDropzone() {
    const zone = $('dropzone');
    $('fileInput').addEventListener('change', (e) => selectFile(e.target.files[0]));
    ['dragenter', 'dragover'].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); zone.classList.add('dragging'); }));
    ['dragleave', 'drop'].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); zone.classList.remove('dragging'); }));
    zone.addEventListener('drop', (e) => selectFile(e.dataTransfer.files[0]));
  }

  // Предмети й заклади освіти для списків: базові + ті, що вже є в каталозі
  const BASE_SUBJECTS = [
    'Алгоритми', 'Архітектура ПЗ', 'Бази даних', 'Вебпрограмування', 'Вища математика',
    'Дискретна математика', 'Комп’ютерні мережі', 'ООП', 'Операційні системи', 'Фізика',
  ];
  const BASE_UNIVERSITIES = ['КНУ', 'КПІ', 'ЛНУ ім. Франка', 'ХНУ'];

  async function fillFromCatalog(subjectCombo, universityCombo) {
    try {
      const res = await callApi('GET /materials (для списків)', `${API_URL}/materials`);
      if (!res.ok) return;
      const { items } = await res.json();
      subjectCombo.setOptions(items.map((m) => m.subject));
      universityCombo.setOptions(items.map((m) => m.university));
    } catch (_) { /* лишаються базові списки */ }
  }

  if (page === 'add') {
    renderAddPage();
    setupDropzone();
    const subjectCombo = window.StudyCombobox.attach($('subjectInput'), { options: BASE_SUBJECTS, newLabel: 'Новий предмет', otherLabel: 'Інше (свій варіант)', otherPlaceholder: 'Впишіть свій предмет' });
    const universityCombo = window.StudyCombobox.attach($('universityInput'), { options: BASE_UNIVERSITIES, newLabel: 'Новий заклад освіти', otherLabel: 'Інший (свій варіант)', otherPlaceholder: 'Впишіть свій заклад освіти' });
    window.StudyCombobox.attach($('courseInput'), {
      options: ['1 курс', '2 курс', '3 курс', '4 курс', '5 курс', '6 курс'],
      strict: true,
      onSelect: (label) => { $('courseValue').value = String(parseInt(label, 10)); },
    });
    if (Access.can(currentUser(), P.MATERIAL_CREATE)) fillFromCatalog(subjectCombo, universityCombo);

    $('createForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!selected) {
        $('dropzone').classList.add('has-error');
        showResult('Додайте файл матеріалу', false);
        return;
      }
      // Кнопка вимкнена на час запиту — подвійний клік не надішле форму двічі
      const submitBtn = event.submitter || $('createForm').querySelector('[type=submit]');
      submitBtn.disabled = true;
      try {
        if (!uploaded) {
          showResult('Завантажуємо файл…', true);
          uploaded = await uploadFile(selected);
          log(`Файл ${uploaded.fileName} завантажено (${uploaded.id})`, 'ok');
        }
        const payload = { ...readForm(), fileId: uploaded.id };
        const key = await getOrReuseKey(payload); // повтор із тими самими даними не створить дубль
        const res = await postMaterial(payload, key);
        if (res.status === 201) {
          const m = await res.json();
          showResult(`Матеріал «${m.title}» додано. `, true);
          $('createResult').append(Object.assign(document.createElement('a'), { href: `material.html?id=${m.id}`, className: 'result-link', textContent: 'Відкрити матеріал →' }));
          $('createForm').reset();
          $('courseInput').value = '3 курс';
          $('courseValue').value = '3';
          resetFile();
        } else if (res.status === 401) {
          renderAddPage(); // сесія завершилась — показуємо заклик увійти
        } else {
          const err = await readError(res);
          if (res.status >= 400 && res.status < 500 && res.status !== 429) await forgetKey(payload);
          showResult(`Помилка ${res.status}: ${describeError(err)}`, false);
        }
      } catch (e) {
        if (e.status === 401) renderAddPage();
        else if (e.error) showResult(`Файл не прийнято: ${e.details ? e.details.map((d) => d.message).join('; ') : describeError(e)}`, false);
        else showResult(`Не вдалося: ${e.message}. Натисніть ще раз, дубля не буде.`, false);
      } finally {
        if (!degraded.isDegraded()) submitBtn.disabled = false;
      }
    });
  }

  // ---------- Сторінка матеріалу ----------
  // Файл віддається лише зареєстрованим, тому качаємо через запит із токеном, а не звичайним посиланням
  // Файл беремо запитом (з токеном, якщо є), а не звичайним посиланням.
  // mode: 'preview' — /files/{id}/preview (PDF, Word, TXT, доступно й гостю); 'download' — /files/{id} (лише зареєстровані)
  async function fetchFileBlob(file, mode) {
    const url = `${API_URL}${file.url}${mode === 'preview' ? '/preview' : ''}`;
    const res = await callApi(`GET ${file.url}${mode === 'preview' ? '/preview' : ''}`, url, { headers: authHeaders(), retry: { retries: 1, timeoutMs: 120000 } });
    if (res.status === 401) { location.href = loginUrl(); return null; }
    if (!res.ok) {
      const err = await readError(res);
      $('mFileNote').textContent = err.code === 'FILE_CONTENT_MISSING'
        ? 'Це тестовий матеріал: файлу на сервері немає.'
        : `Не вдалося отримати файл: ${err.details ? err.details.map((d) => d.message).join('; ') : describeError(err)}`;
      return null;
    }
    return res.blob();
  }

  async function withFileButtons(task) {
    $('mPreview').disabled = true;
    $('mDownload').disabled = true;
    $('mFileNote').textContent = '';
    try { await task(); } catch (e) { $('mFileNote').textContent = `Не вдалося показати файл: ${e.message}`; }
    finally { $('mPreview').disabled = false; $('mDownload').disabled = false; }
  }

  function downloadFile(file) {
    return withFileButtons(async () => {
      const blob = await fetchFileBlob(file, 'download');
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = Object.assign(document.createElement('a'), { href: url, download: file.fileName });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    });
  }

  // Перегляд прямо на сторінці.
  // PDF, Word (.docx), TXT — для всіх, через /preview. PDF показуємо без панелі браузера (без кнопок «скачати» / «друк»).
  // Відео, аудіо, картинки — лише зареєстрованим (вони однаково можуть їх скачати).
  const DOC_PREVIEW = ['pdf', 'docx', 'txt'];
  const MEDIA_PREVIEW = { mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
  let previewUrl = null;

  function closePreview() {
    $('previewCard').hidden = true;
    $('previewBody').innerHTML = '';
    if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
  }

  function showPreview(file, node) {
    $('previewBody').appendChild(node);
    $('previewTitle').textContent = `Перегляд: ${file.fileName}`;
    $('previewCard').hidden = false;
    $('previewCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function previewFile(file) {
    const ext = file.fileName.includes('.') ? file.fileName.split('.').pop().toLowerCase() : '';
    const isDoc = DOC_PREVIEW.includes(ext);
    const media = MEDIA_PREVIEW[ext];
    const canDownload = Access.can(currentUser(), P.FILE_READ);
    if (!isDoc && !(media && canDownload)) {
      let note;
      if (canDownload) note = `Файли .${ext} на сайті не показуються. Натисніть «Скачати», щоб відкрити файл на пристрої.`;
      else if (media) note = 'Відео, аудіо й картинки можна переглянути після входу.';
      else if (ext === 'doc') note = 'Старий формат Word (.doc) на сайті не показується. Його можна скачати після входу.';
      else note = `Файли .${ext} на сайті не показуються. Їх можна скачати після входу.`;
      $('mFileNote').textContent = note;
      return Promise.resolve();
    }
    return withFileButtons(async () => {
      const raw = await fetchFileBlob(file, isDoc ? 'preview' : 'download');
      if (!raw) return;
      closePreview();
      if (ext === 'txt') {
        showPreview(file, Object.assign(document.createElement('pre'), { className: 'preview-text', textContent: await raw.text() }));
      } else if (ext === 'docx') {
        const box = document.createElement('div');
        box.className = 'preview-docx';
        await window.StudyDocx.render(await raw.arrayBuffer(), box);
        showPreview(file, box);
      } else if (ext === 'pdf') {
        previewUrl = URL.createObjectURL(new Blob([raw], { type: 'application/pdf' }));
        // #toolbar=0 ховає панель вбудованого переглядача (кнопки «скачати», «друк»)
        showPreview(file, Object.assign(document.createElement('iframe'), { src: `${previewUrl}#toolbar=0&navpanes=0`, title: file.fileName, className: 'preview-frame' }));
      } else {
        previewUrl = URL.createObjectURL(new Blob([raw], { type: media }));
        let el;
        if (ext === 'mp4') el = Object.assign(document.createElement('video'), { src: previewUrl, controls: true, className: 'preview-video' });
        else if (ext === 'mp3' || ext === 'wav') el = Object.assign(document.createElement('audio'), { src: previewUrl, controls: true, className: 'preview-audio' });
        else el = Object.assign(document.createElement('img'), { src: previewUrl, alt: file.fileName, className: 'preview-image' });
        showPreview(file, el);
      }
    });
  }

  // Гість: не даємо зберегти перегляд правою кнопкою (повністю заборонити збереження неможливо)
  document.addEventListener('contextmenu', (e) => {
    if (!Access.can(currentUser(), P.FILE_READ) && e.target.closest && e.target.closest('#previewBody')) e.preventDefault();
  });

  async function loadMaterialPage() {
    const id = new URLSearchParams(location.search).get('id');

    try {
      const res = await callApi(`GET /materials/${id}`, `${API_URL}/materials/${encodeURIComponent(id)}`, { headers: authHeaders() });
      if (res.status === 401) { location.replace(loginUrl()); return; }
      if (!res.ok) {
        const err = await readError(res);
        $('materialError').textContent = res.status === 404 ? 'Матеріал не знайдено або видалено.' : describeError(err);
        return;
      }
      const m = await res.json();
      document.title = `${m.title} · StudySwap`;
      $('mTitle').textContent = m.title;
      $('mType').textContent = m.type;
      $('mSubject').textContent = m.subject;
      $('mCourse').textContent = `${m.course} курс`;
      $('mUniversity').textContent = m.university;
      $('mAuthor').textContent = m.authorNickname;
      $('mDate').textContent = formatDate(m.createdAt);
      $('mDescription').textContent = m.description || 'Опису немає.';
      $('mFileName').textContent = `${m.file.fileName} · ${formatSize(m.file.sizeBytes)}`;
      // Переглянути може кожен; скачати — лише зареєстровані. Гість натискає «Скачати» → вхід і повернення сюди
      const canDownload = Access.can(currentUser(), P.FILE_READ);
      $('mGuestNote').hidden = canDownload;
      $('mPreview').onclick = () => previewFile(m.file);
      if (canDownload) {
        $('mDownload').textContent = 'Скачати';
        $('mDownload').onclick = () => downloadFile(m.file);
      } else {
        $('mDownload').textContent = '🔒 Скачати';
        $('mDownload').onclick = () => { location.href = loginUrl(); };
        $('mLogin').href = loginUrl();
        $('mRegister').href = loginUrl().replace('#login', '#register');
      }

      const canDelete = Access.canManageMaterial(currentUser(), m, 'delete');
      $('mDelete').hidden = !canDelete;
      $('mAccessNote').textContent = canDelete
        ? (currentUser().id === m.authorId ? 'Це ваш матеріал: ви можете його видалити.' : 'Ви адмін: можете видалити будь-який матеріал.')
        : '';
      $('mDelete').onclick = async () => { if (await deleteMaterial(m)) location.href = 'index.html'; };
      setupReport(m);
      $('materialCard').hidden = false;
      loadComments(m);
    } catch (e) {
      $('materialError').textContent = `Не вдалося завантажити: ${e.message} (requestId: ${e.requestId})`;
    }
  }

  // ---------- Скарга на матеріал (material.html) ----------
  const REPORT_MAX = 1000;

  function setupReport(material) {
    const user = currentUser();
    // Автор на свій матеріал не скаржиться; гість бачить посилання, але йде на вхід
    $('mReport').hidden = Boolean(user && user.id === material.authorId);
    $('mReport').onclick = () => {
      if (!Access.can(currentUser(), P.REPORT_CREATE)) { location.href = loginUrl(); return; }
      $('reportTitle').textContent = `Скарга на «${material.title}»`;
      $('reportResult').textContent = '';
      $('reportDialog').showModal();
      $('reportText').focus();
    };
    $('reportForm').onsubmit = (event) => submitReport(event, material);
  }

  async function submitReport(event, material) {
    event.preventDefault();
    const text = $('reportText').value.trim();
    $('reportResult').textContent = '';
    if (!text) { $('reportResult').textContent = 'Опишіть, що не так із матеріалом.'; return; }

    const submitBtn = event.submitter || $('reportForm').querySelector('[type=submit]');
    submitBtn.disabled = true;
    const payload = { materialId: material.id, text };
    try {
      const key = await getOrReuseKey(payload); // повтор після збою з тим самим текстом не створить другу скаргу
      const res = await callApi('POST /reports', `${API_URL}/reports`, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify(payload), idempotencyKey: key,
      });
      if (res.status === 201) {
        await forgetKey(payload);
        $('reportDialog').close();
        $('reportText').value = '';
        $('reportCounter').textContent = `0 / ${REPORT_MAX}`;
        $('mReport').hidden = true;
        $('mReportNote').textContent = 'Скаргу надіслано ✓ Про рішення адміна повідомимо в сповіщеннях.';
      } else if (res.status === 401) {
        location.href = loginUrl();
      } else {
        const err = await readError(res);
        if (res.status >= 400 && res.status < 500 && res.status !== 429) await forgetKey(payload);
        $('reportResult').textContent = res.status === 404 ? 'Матеріал уже видалено.' : `Помилка ${res.status}: ${describeError(err)}`;
      }
    } catch (e) {
      $('reportResult').textContent = `Не вдалося надіслати: ${e.message}. Натисніть ще раз, дубля не буде.`;
    } finally {
      if (!degraded.isDegraded()) submitBtn.disabled = false;
    }
  }

  // ---------- Коментарі (material.html): читають усі, пишуть зареєстровані ----------
  const COMMENT_MAX = 1000;
  const formatDateTime = (iso) => new Date(iso).toLocaleString('uk-UA', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });

  function renderComment(c, material) {
    const li = Object.assign(document.createElement('li'), { className: 'comment' });
    const avatar = Object.assign(document.createElement('span'), { className: 'avatar', textContent: initials(c.authorNickname) });
    avatar.setAttribute('aria-hidden', 'true');
    const head = Object.assign(document.createElement('div'), { className: 'comment-head' });
    head.append(
      Object.assign(document.createElement('b'), { textContent: c.authorNickname }),
      Object.assign(document.createElement('span'), { className: 'comment-date', textContent: `· ${formatDateTime(c.createdAt)}` }),
    );
    if (c.authorId === material.authorId) {
      head.append(Object.assign(document.createElement('span'), { className: 'comment-author-badge', textContent: 'автор' }));
    }
    // Видаляють лише адмін і суперадмін (модерація); решта кнопки не бачить, сервер однаково перевіряє права
    if (Access.can(currentUser(), P.COMMENT_DELETE_ANY)) {
      const del = Object.assign(document.createElement('button'), { type: 'button', className: 'comment-delete', textContent: 'Видалити' });
      del.dataset.api = '';
      del.onclick = () => deleteComment(c, material, li, del);
      head.append(del);
    }
    // textContent, а не innerHTML: текст коментаря — від користувача
    const body = document.createElement('div');
    body.append(head, Object.assign(document.createElement('p'), { className: 'comment-text', textContent: c.text }));
    li.append(avatar, body);
    return li;
  }

  async function deleteComment(c, material, li, btn) {
    if (!window.confirm(`Видалити коментар ${c.authorNickname}?`)) return;
    btn.disabled = true;
    $('commentsError').textContent = '';
    try {
      const url = `${API_URL}/materials/${material.id}/comments/${c.id}`;
      const res = await callApi(`DELETE /materials/${material.id}/comments/${c.id}`, url, { method: 'DELETE', headers: authHeaders() });
      // 404 — коментар уже видалив інший адмін: прибираємо його й тут
      if (res.status === 204 || res.status === 404) {
        li.remove();
        showCommentCount($('commentsList').children.length);
        return;
      }
      if (res.status === 401) { location.href = loginUrl(); return; }
      $('commentsError').textContent = `Не вдалося видалити: ${describeError(await readError(res))}`;
    } catch (e) {
      $('commentsError').textContent = `Не вдалося видалити: ${e.message}`;
    }
    btn.disabled = false;
  }

  function showCommentCount(total) {
    $('commentsCount').textContent = total ? `(${total})` : '';
    $('commentsEmpty').hidden = total > 0;
  }

  async function loadComments(material) {
    $('commentsCard').hidden = false;
    const canComment = Access.can(currentUser(), P.COMMENT_CREATE);
    $('commentForm').hidden = !canComment;
    $('commentGuestNote').hidden = canComment;
    if (!canComment) {
      $('cLogin').href = loginUrl();
      $('cRegister').href = loginUrl().replace('#login', '#register');
    }
    $('commentForm').onsubmit = (event) => submitComment(event, material);

    try {
      const res = await callApi(`GET /materials/${material.id}/comments`, `${API_URL}/materials/${material.id}/comments`, { headers: authHeaders() });
      if (!res.ok) { $('commentsError').textContent = `Коментарі не завантажились: ${describeError(await readError(res))}`; return; }
      const { items, total } = await res.json();
      $('commentsList').replaceChildren(...items.map((c) => renderComment(c, material)));
      showCommentCount(total);
      // Перехід зі сповіщення: картка була прихована, тож браузер сам до неї не прокрутив
      if (location.hash === '#commentsCard') $('commentsCard').scrollIntoView({ behavior: 'smooth' });
    } catch (e) {
      $('commentsError').textContent = `Коментарі не завантажились: ${e.message}`;
    }
  }

  async function submitComment(event, material) {
    event.preventDefault();
    const text = $('commentText').value.trim();
    $('commentResult').textContent = '';
    if (!text) { $('commentResult').textContent = 'Напишіть текст коментаря.'; return; }

    const submitBtn = event.submitter || $('commentForm').querySelector('[type=submit]');
    submitBtn.disabled = true; // подвійний клік не надішле коментар двічі
    const payload = { materialId: material.id, text };
    try {
      const key = await getOrReuseKey(payload); // повтор після збою з тим самим текстом не створить дубль
      const res = await callApi(`POST /materials/${material.id}/comments`, `${API_URL}/materials/${material.id}/comments`, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify({ text }), idempotencyKey: key,
      });
      if (res.status === 201) {
        await forgetKey(payload); // такий самий текст пізніше — уже новий коментар
        $('commentsList').append(renderComment(await res.json(), material));
        showCommentCount($('commentsList').children.length);
        $('commentText').value = '';
        $('commentCounter').textContent = `0 / ${COMMENT_MAX}`;
      } else if (res.status === 401) {
        location.href = loginUrl(); // сесія завершилась
      } else {
        const err = await readError(res);
        if (res.status >= 400 && res.status < 500 && res.status !== 429) await forgetKey(payload);
        $('commentResult').textContent = res.status === 404 ? 'Матеріал видалено, коментувати вже не можна.' : `Помилка ${res.status}: ${describeError(err)}`;
      }
    } catch (e) {
      $('commentResult').textContent = `Не вдалося надіслати: ${e.message}. Натисніть ще раз, дубля не буде.`;
    } finally {
      if (!degraded.isDegraded()) submitBtn.disabled = false;
    }
  }

  // ---------- Профіль ----------
  const initials = (name) => name.trim().split(/[\s_.-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

  // Після зміни нікнейма оновлюємо збережену сесію, щоб шапка показала нове ім'я
  function updateSessionUser(user) {
    if (!session) return;
    const secondsLeft = Math.max(1, Math.round((session.expiresAt - Date.now()) / 1000));
    session = Session.save({ accessToken: session.token, expiresIn: secondsLeft, user: { ...session.user, ...user } });
    renderSession();
  }

  function renderProfileHead(me) {
    $('pAvatar').textContent = initials(me.nickname);
    $('pNickname').textContent = me.nickname;
    $('pRole').textContent = Access.roleLabel(me.role);
    $('pRole').className = `profile-role role-${me.role}`;
    $('pRole').hidden = me.role === 'user';
    $('pLogin').textContent = `@${me.login}`;
    $('pEmail').textContent = me.email;
    const f = $('profileForm');
    f.nickname.value = me.nickname;
    f.email.value = me.email;
    f.login.value = me.login;
  }

  const isAdmin = () => Access.isAdmin(currentUser());

  function profileRow(m) {
    const tr = document.createElement('tr');
    const title = cell('', 'title');
    title.appendChild(Object.assign(document.createElement('a'), { href: `material.html?id=${m.id}`, textContent: m.title }));
    const typeTd = cell('');
    typeTd.appendChild(Object.assign(document.createElement('span'), { className: 'chip', textContent: m.type }));
    const actions = cell('', 'actions');
    const user = currentUser();
    if (Access.canManageMaterial(user, m, 'update')) {
      const edit = Object.assign(document.createElement('button'), { className: 'btn btn-outline btn-xs', textContent: 'Редагувати' });
      edit.dataset.api = '';
      edit.addEventListener('click', () => openEdit(m));
      actions.appendChild(edit);
    }
    if (Access.canManageMaterial(user, m, 'delete')) {
      const del = Object.assign(document.createElement('button'), { className: 'btn btn-danger btn-xs', textContent: 'Видалити' });
      del.dataset.api = '';
      del.addEventListener('click', async () => { if (await deleteMaterial(m)) loadProfileMaterials(); });
      actions.appendChild(del);
    }
    const authorTd = cell(m.authorNickname || '—');
    authorTd.hidden = !isAdmin();
    tr.append(title, cell(m.subject), cell(String(m.course)), typeTd, authorTd, cell(formatDate(m.createdAt)), actions);
    return tr;
  }

  async function loadProfileMaterials() {
    $('pListError').textContent = '';
    // Адмін керує всіма матеріалами, користувач — своїми
    const url = isAdmin() ? `${API_URL}/materials` : `${API_URL}/users/me/materials`;
    try {
      const res = await callApi(isAdmin() ? 'GET /materials' : 'GET /users/me/materials', url, { headers: authHeaders() });
      if (res.status === 401) { location.replace(loginUrl()); return; }
      if (!res.ok) { $('pListError').textContent = describeError(await readError(res)); return; }
      const { items, total } = await res.json();
      $('pCount').textContent = String(total);
      const tbody = $('pList');
      tbody.innerHTML = '';
      if (!items.length) {
        const tr = document.createElement('tr');
        tr.className = 'empty';
        const td = cell('');
        td.colSpan = 7;
        td.append('Ви ще нічого не додали. ', Object.assign(document.createElement('a'), { href: 'add.html', textContent: 'Додати перший матеріал →' }));
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }
      items.forEach((m) => tbody.appendChild(profileRow(m)));
    } catch (e) {
      $('pListError').textContent = `Не вдалося завантажити: ${e.message}`;
    }
  }

  // Редагування матеріалу у вікні; надсилаємо лише змінені поля (PATCH)
  let editing = null;
  let editNewFile = null;
  function openEdit(m) {
    editing = m;
    editNewFile = null;
    const f = $('editForm');
    f.title.value = m.title;
    f.subject.value = m.subject;
    f.university.value = m.university;
    $('editFileInput').value = '';
    $('editFileName').textContent = `📄 ${m.file.fileName}`;
    $('editFileNote').textContent = 'Залиште як є або оберіть новий файл';
    $('editFileNote').className = 'field-note';
    f.course.value = String(m.course);
    f.type.value = m.type;
    f.description.value = m.description || '';
    $('editResult').textContent = '';
    $('editDialog').showModal();
  }

  async function saveEdit(event) {
    event.preventDefault();
    const f = $('editForm');
    const next = {
      title: f.title.value.trim(), subject: f.subject.value.trim(), university: f.university.value.trim(),
      course: Number(f.course.value), type: f.type.value, description: f.description.value.trim(),
    };
    const changes = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== (editing[k] ?? '')));
    if (!Object.keys(changes).length && !editNewFile) { $('editDialog').close(); return; }
    // Новий файл: спершу POST /files, потім його id іде в PATCH як fileId
    if (editNewFile) {
      try {
        $('editResult').className = 'result ok';
        $('editResult').textContent = 'Завантажуємо новий файл…';
        changes.fileId = (await uploadFile(editNewFile)).id;
      } catch (e) {
        $('editResult').className = 'result bad';
        $('editResult').textContent = e.details ? e.details.map((d) => d.message).join('; ') : `Файл не прийнято: ${e.message || describeError(e)}`;
        return;
      }
    }
    const res = await callApi(`PATCH /materials/${editing.id}`, `${API_URL}/materials/${editing.id}`, {
      method: 'PATCH', headers: authHeaders(), body: JSON.stringify(changes),
    });
    if (res.ok) { $('editDialog').close(); loadProfileMaterials(); return; }
    const err = await readError(res);
    $('editResult').className = 'result bad';
    $('editResult').textContent = res.status === 403 ? 'Недостатньо прав' : (err.details ? err.details.map((d) => d.message).join('; ') : describeError(err));
  }

  const ACCOUNT_MESSAGES = {
    NICKNAME_TAKEN: 'Такий нікнейм уже зайнятий',
    EMAIL_TAKEN: 'Акаунт із такою поштою вже існує',
    WRONG_PASSWORD: 'Поточний пароль неправильний',
  };
  const accountError = (e) => ACCOUNT_MESSAGES[e.code] || (e.details ? e.details.map((d) => d.message).join('; ') : describeError(e));
  const setResult = (id, text, ok) => { $(id).textContent = text; $(id).className = `result ${ok ? 'ok' : 'bad'}`; };


  // ---------- Суперадмін: призначення адмінів ----------
  function roleRow(u) {
    const tr = document.createElement('tr');
    const roleTd = cell('');
    roleTd.appendChild(Object.assign(document.createElement('span'), { className: `role-chip ${u.role}`, textContent: Access.roleLabel(u.role) }));
    const actions = cell('', 'actions');
    const me = currentUser();
    if (u.id !== me.id && u.role !== 'superadmin') {
      const toAdmin = u.role !== 'admin';
      const btn = Object.assign(document.createElement('button'), {
        className: `btn btn-xs ${toAdmin ? 'btn-outline' : 'btn-danger'}`,
        textContent: toAdmin ? 'Зробити адміном' : 'Зняти адміна',
      });
      btn.dataset.api = '';
      btn.addEventListener('click', () => changeRole(u, toAdmin ? 'admin' : 'user'));
      actions.appendChild(btn);
    }
    tr.append(cell(u.nickname), cell(`@${u.login}`), cell(u.email), roleTd, actions);
    return tr;
  }

  async function loadRoles() {
    const q = $('rolesSearch').value.trim();
    const res = await callApi('GET /users', `${API_URL}/users${q ? `?q=${encodeURIComponent(q)}` : ''}`, { headers: authHeaders() });
    if (!res.ok) { setResult('rolesResult', describeError(await readError(res)), false); return; }
    const { items } = await res.json();
    const tbody = $('rolesList');
    tbody.innerHTML = '';
    if (!items.length) {
      const tr = document.createElement('tr');
      tr.className = 'empty';
      const td = cell('Нікого не знайдено');
      td.colSpan = 5;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    items.forEach((u) => tbody.appendChild(roleRow(u)));
  }

  async function changeRole(u, role) {
    const question = role === 'admin' ? `Зробити ${u.nickname} адміном?` : `Зняти з ${u.nickname} роль адміна?`;
    if (!window.confirm(question)) return;
    const res = await callApi(`PATCH /users/${u.id}/role`, `${API_URL}/users/${u.id}/role`, {
      method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ role }),
    });
    if (res.ok) {
      setResult('rolesResult', role === 'admin' ? `${u.nickname} тепер адмін ✓` : `${u.nickname} більше не адмін ✓`, true);
      loadRoles();
    } else {
      const err = await readError(res);
      setResult('rolesResult', res.status === 403 ? 'Недостатньо прав' : describeError(err), false);
    }
  }

  let rolesTimer = null;
  function setupRoles() {
    $('rolesCard').hidden = false;
    $('rolesSearch').addEventListener('input', () => { clearTimeout(rolesTimer); rolesTimer = setTimeout(loadRoles, 300); });
    loadRoles();
  }

  // ---------- Скарги в профілі адміна: таблиця, вікно скарги й рішення ----------
  const REPORTS_PAGE_SIZE = 20;
  let reportsPage = 1;
  let viewing = null; // скарга, відкрита у вікні

  const REPORT_STATUS = { open: 'Нова', resolved: 'Задоволено', rejected: 'Відхилено' };
  // Дія з кнопки рішення → тіло POST /reports/{id}/decision
  const DECISIONS = {
    resolve: { result: 'resolved' },
    remove: { result: 'resolved', deleteMaterial: true },
    reject: { result: 'rejected' },
  };

  const statusLabel = (r) => REPORT_STATUS[r.status] + (r.decision && r.decision.deleteMaterial ? ' · матеріал видалено' : '');

  function reportRow(r) {
    const tr = document.createElement('tr');
    tr.title = 'Відкрити скаргу';
    tr.addEventListener('click', () => openReport(r));
    const title = cell(r.materialTitle, 'title');
    const text = cell(r.text, 'report-text');
    const actions = cell('', 'actions');
    if (r.status === 'open') {
      // Швидкий шлях: те саме вікно скарги, де вибрана дія вже підсвічена
      const btn = (label, cls, action, hint) => {
        const b = Object.assign(document.createElement('button'), { type: 'button', className: `btn ${cls} btn-xs`, textContent: label, title: hint });
        b.setAttribute('aria-label', hint);
        b.dataset.api = '';
        b.addEventListener('click', (e) => { e.stopPropagation(); openReport(r, action); });
        return b;
      };
      actions.append(
        btn('✓', 'btn-outline', 'resolve', 'Задовольнити'),
        btn('✕', 'btn-outline', 'reject', 'Відхилити'),
        btn('🗑', 'btn-danger', 'remove', 'Задовольнити й видалити матеріал'),
      );
    } else {
      actions.appendChild(Object.assign(document.createElement('span'), { className: `report-status ${r.status}`, textContent: statusLabel(r) }));
    }
    tr.append(title, cell(r.reporterNickname), text, cell(formatDate(r.createdAt)), actions);
    return tr;
  }

  async function loadReports() {
    $('reportsResult').textContent = '';
    const status = $('reportsStatus').value;
    const query = new URLSearchParams({ page: String(reportsPage) });
    if (status) query.set('status', status);
    try {
      const res = await callApi('GET /reports', `${API_URL}/reports?${query}`, { headers: authHeaders() });
      if (res.status === 401) { location.replace(loginUrl()); return; }
      if (!res.ok) { $('reportsResult').textContent = describeError(await readError(res)); return; }
      const { items, total, page } = await res.json();
      const tbody = $('reportsList');
      if (!items.length) {
        const empty = Object.assign(document.createElement('tr'), { className: 'empty' });
        empty.appendChild(Object.assign(document.createElement('td'), { colSpan: 5, textContent: status === 'open' ? 'Нових скарг немає 🎉' : 'Скарг немає' }));
        tbody.replaceChildren(empty);
      } else {
        tbody.replaceChildren(...items.map(reportRow));
      }
      const pages = Math.max(1, Math.ceil(total / REPORTS_PAGE_SIZE));
      $('reportsPager').hidden = pages <= 1;
      $('reportsPage').textContent = `${page} з ${pages}`;
      $('reportsPrev').disabled = page <= 1;
      $('reportsNext').disabled = page >= pages;
    } catch (e) {
      $('reportsResult').textContent = `Скарги не завантажились: ${e.message}`;
    }
  }

  // Вікно скарги: повне повідомлення, перехід до матеріалу; для нової — коментар і рішення.
  // chosen — дія, з якою відкрили вікно зі значка в таблиці (її кнопка підсвічена)
  function openReport(r, chosen = null) {
    viewing = r;
    const deleted = Boolean(r.decision && r.decision.deleteMaterial);
    $('rvTitle').textContent = `Скарга #${r.id}`;
    $('rvStatus').textContent = statusLabel(r);
    $('rvStatus').className = `report-status ${r.status}`;
    $('rvMaterial').textContent = `«${r.materialTitle}»`;
    $('rvOpenMaterial').href = `material.html?id=${r.materialId}`;
    $('rvOpenMaterial').hidden = deleted;
    $('rvMaterialGone').hidden = !deleted;
    $('rvAuthor').textContent = r.materialAuthorNickname;
    $('rvReporter').textContent = r.reporterNickname;
    $('rvDate').textContent = formatDateTime(r.createdAt);
    $('rvText').textContent = r.text;
    $('rvResult').textContent = '';

    const open = r.status === 'open';
    $('rvActions').hidden = !open;
    $('rvDecision').hidden = open;
    if (open) {
      $('rvComment').value = '';
      $('reportViewForm').querySelectorAll('.report-decisions .btn').forEach((b) => b.classList.toggle('is-chosen', b.value === chosen));
    } else {
      const comment = r.decision && r.decision.comment ? `Коментар: ${r.decision.comment}` : 'Без коментаря.';
      const when = r.decision ? `${formatDateTime(r.decision.reviewedAt)}. ` : '';
      $('rvDecisionText').textContent = `${statusLabel(r)}, ${when}${comment}`;
    }
    $('reportViewDialog').showModal();
    const focusBtn = chosen && $('reportViewForm').querySelector(`.report-decisions [value="${chosen}"]`);
    if (focusBtn) focusBtn.focus();
  }

  async function submitDecision(event) {
    event.preventDefault();
    const action = event.submitter && event.submitter.value;
    if (!viewing || !DECISIONS[action]) return;
    const body = { ...DECISIONS[action] };
    const comment = $('rvComment').value.trim();
    if (comment) body.comment = comment;
    const buttons = $('reportViewForm').querySelectorAll('.report-decisions .btn');
    buttons.forEach((b) => { b.disabled = true; });
    try {
      const res = await callApi(`POST /reports/${viewing.id}/decision`, `${API_URL}/reports/${viewing.id}/decision`, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify(body),
      });
      if (res.ok || res.status === 409) {
        // 409 — скаргу вже розглянув інший адмін: просто оновлюємо таблицю
        $('reportViewDialog').close();
        if (res.status === 409) $('reportsResult').textContent = 'Цю скаргу вже розглянув інший адмін.';
        loadReports();
        if (body.deleteMaterial) loadProfileMaterials();
      } else if (res.status === 401) {
        location.replace(loginUrl());
      } else {
        $('rvResult').textContent = describeError(await readError(res));
      }
    } catch (e) {
      $('rvResult').textContent = `Не вдалося: ${e.message}`;
    } finally {
      if (!degraded.isDegraded()) buttons.forEach((b) => { b.disabled = false; });
    }
  }

  function setupReports() {
    $('reportsCard').hidden = false;
    $('reportsStatus').addEventListener('change', () => { reportsPage = 1; loadReports(); });
    $('reportsPrev').addEventListener('click', () => { reportsPage -= 1; loadReports(); });
    $('reportsNext').addEventListener('click', () => { reportsPage += 1; loadReports(); });
    $('reportViewForm').addEventListener('submit', submitDecision);
    $('rvClose').addEventListener('click', () => $('reportViewDialog').close());
    loadReports();
  }

  async function loadProfilePage() {
    if (!currentUser()) { location.replace(loginUrl()); return; }
    try {
      const res = await callApi('GET /users/me', `${API_URL}/users/me`, { headers: authHeaders() });
      if (res.status === 401) { location.replace(loginUrl()); return; }
      if (!res.ok) throw await readError(res);
      const me = await res.json();
      renderProfileHead(me);
      updateSessionUser(me);
    } catch (e) {
      renderProfileHead({ ...currentUser(), login: currentUser().login || '', email: currentUser().email || '' });
    }
    $('pMaterialsTitle').textContent = isAdmin() ? 'Всі матеріали' : 'Мої матеріали';
    $('pAuthorCol').hidden = !isAdmin();
    if (Access.can(currentUser(), P.REPORT_REVIEW)) setupReports();
    if (Access.can(currentUser(), P.USER_ROLE_MANAGE)) setupRoles();
    loadProfileMaterials();

    $('profileForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const f = event.target;
      const me = currentUser();
      const changes = {};
      if (f.nickname.value.trim() !== me.nickname) changes.nickname = f.nickname.value.trim();
      if (f.email.value.trim() !== me.email) changes.email = f.email.value.trim();
      if (!Object.keys(changes).length) { setResult('profileResult', 'Нічого не змінено', true); return; }
      const res = await callApi('PATCH /users/me', `${API_URL}/users/me`, { method: 'PATCH', headers: authHeaders(), body: JSON.stringify(changes) });
      if (res.ok) {
        const updated = await res.json();
        renderProfileHead(updated);
        updateSessionUser(updated);
        setResult('profileResult', 'Збережено ✓', true);
      } else {
        setResult('profileResult', accountError(await readError(res)), false);
      }
    });

    $('passwordForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const f = event.target;
      const body = { currentPassword: f.currentPassword.value, newPassword: f.newPassword.value };
      const res = await callApi('POST /users/me/password', `${API_URL}/users/me/password`, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify(body), retry: { retries: 0 },
      });
      if (res.status === 204) { f.reset(); setResult('passwordResult', 'Пароль змінено ✓', true); }
      else setResult('passwordResult', accountError(await readError(res)), false);
    });

    $('logoutBtn2').addEventListener('click', () => $('logoutBtn').click());
    $('editForm').addEventListener('submit', saveEdit);
    $('editFileInput').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const problem = checkFile(file);
      editNewFile = problem ? null : file;
      $('editFileName').textContent = problem ? `📄 ${editing.file.fileName}` : `📄 ${file.name} (новий)`;
      $('editFileNote').textContent = problem || `${formatSize(file.size)} · замінить поточний файл після «Зберегти»`;
      $('editFileNote').className = problem ? 'field-note bad-note' : 'field-note';
    });
    $('editCancel').addEventListener('click', () => $('editDialog').close());
  }

  // ---------- Кнопка «Знайти матеріал →»: пошук посередині екрана, курсор у полі ----------
  document.querySelectorAll('a[href="#searchInput"]').forEach((link) => link.addEventListener('click', (event) => {
    const input = $('searchInput');
    if (!input) return;
    event.preventDefault();
    input.closest('form').scrollIntoView({ behavior: 'smooth', block: 'center' });
    input.focus({ preventScroll: true });
  }));

  // ---------- Порожній пошук: не відправляємо, просимо вписати текст ----------
  document.querySelectorAll('form[action="search.html"]').forEach((form) => {
    const input = form.querySelector('input[name="q"]');
    input.addEventListener('input', () => input.setCustomValidity(''));
    form.addEventListener('submit', (event) => {
      if (input.value.trim()) return;
      event.preventDefault();
      input.value = '';
      input.setCustomValidity('Впишіть текст');
      input.reportValidity();
      input.focus();
    });
  });

  // ---------- Старт ----------
  $('retryNowBtn').addEventListener('click', () => degraded.retryNow());
  renderSession();

  if (page === 'material') {
    loadMaterialPage();
    $('previewClose').addEventListener('click', closePreview);
    $('commentText').addEventListener('input', () => { $('commentCounter').textContent = `${$('commentText').value.length} / ${COMMENT_MAX}`; });
    $('reportText').addEventListener('input', () => { $('reportCounter').textContent = `${$('reportText').value.length} / ${REPORT_MAX}`; });
    $('reportCancel').addEventListener('click', () => $('reportDialog').close());
  }
  if (page === 'profile') loadProfilePage();
  checkHealth().then((ok) => { if (ok && (page === 'home' || page === 'search')) loadMaterials(); });
}());
