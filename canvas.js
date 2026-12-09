// Canvas: list courses and their content via the REST API (session cookie), export everything to a zip.
let CV = '';
const cvCourses = new Map();

// ponytail: global limit of 6 in-flight requests keeps Canvas' rate limiter happy; raise if exports feel slow
let slots = 6; const waiting = [];
const slot = () => slots > 0 ? (slots--, Promise.resolve()) : new Promise(r => waiting.push(r));
const free = () => waiting.length ? waiting.shift()() : slots++;
async function cget(p, accept = 'application/json') {
  for (let i = 0; ; i++) {
    await slot();
    let r; try { r = await fetch(p.startsWith('http') ? p : CV + p, { credentials: 'include', headers: { Accept: accept } }); } finally { free(); }
    if (r.status === 403 && i < 4 && /rate limit/i.test(await r.clone().text())) { await new Promise(res => setTimeout(res, 2000 * (i + 1))); continue; }
    if (!r.ok) throw new Error(`${r.status} ${p}`);
    return r;
  }
}
// Session-authenticated Canvas JSON starts with `while(1);`
const cjson = async p => JSON.parse((await (await cget(p)).text()).replace(/^while\(1\);/, ''));
async function call(p) {
  const out = [];
  for (let u = p + (p.includes('?') ? '&' : '?') + 'per_page=100'; u;) {
    const r = await cget(u);
    out.push(...JSON.parse((await r.text()).replace(/^while\(1\);/, '')));
    u = r.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  }
  return out;
}
const chtml = async p => parse(await (await cget(p, 'text/html')).text());
const bytes = async url => new Uint8Array(await (await cget(url)).arrayBuffer());
const clean = s => (s || 'file').replace(/[\/\\:*?"<>|\x00-\x1f]+/g, '_').trim();

async function cvConnect(origin) {
  CV = origin;
  const me = await cjson('/api/v1/users/self');
  try { localStorage.canvas = origin; } catch {}
  cvCourses.clear();
  for (const x of await call('/api/v1/courses?include[]=term&include[]=teachers&state[]=available&state[]=completed')) {
    if (!x.name) continue; // date-restricted courses come back without details
    cvCourses.set('cv' + x.id, { id: 'cv' + x.id, cid: x.id, cv: true, name: courseCode(x.course_code, x.name) || x.name, term: x.term?.name || '',
      prof: lastName(x.teachers?.[0]?.display_name || ''), subs: null, picked: new Set(), all: false });
  }
  return me.name || '';
}

// Every exportable thing in a course, grouped by category (category = folder name).
async function cvList(c) {
  const b = `/api/v1/courses/${c.cid}`, L = p => call(b + p).catch(() => []);
  const [syl, mods, as, quizzes, pages, discs, anns, files, folders] = await Promise.all([
    cjson(b + '?include[]=syllabus_body').catch(() => null), L('/modules?include[]=items'), L('/assignments?order_by=position'),
    L('/quizzes'), L('/pages?sort=title'), L('/discussion_topics'), L('/discussion_topics?only_announcements=true'),
    L('/files?sort=name'), L('/folders')]);
  const dirs = new Map(folders.map(f => [f.id, f.full_name.split('/').slice(1).map(clean).join('/')]));
  const it = (cat, name, x, key = x.id) => ({ cat, name, path: `${c.id}:${cat}:${key}`, x });
  c.subs = [
    ...(syl?.syllabus_body ? [it('Syllabus', 'Syllabus', { body: syl.syllabus_body }, 0)] : []),
    ...mods.map(x => it('Modules', x.name, x)),
    ...as.map(x => it('Assignments', x.name, x)),
    ...quizzes.map(x => it('Quizzes', x.title, x)),
    ...pages.map(x => it('Pages', x.title, x, x.page_id)),
    ...discs.map(x => it('Discussions', x.title, x)),
    ...anns.map(x => it('Announcements', x.title, x)),
    ...files.map(x => it('Files', x.display_name, { ...x, dir: dirs.get(x.folder_id) || '' })),
  ];
}

// An item's export is { html, files: [[relpath, data]], links: [url] }.
// One output -> flat file; more -> folder named after the item.
function place(dir, base, { html, files = [], links = [] }, folder) {
  const all = [...(html ? [[base + '.html', html]] : []), ...files, ...(links.length ? [['links.txt', [...new Set(links)].join('\n') + '\n']] : [])];
  const j = (...p) => p.filter(Boolean).join('/');
  return all.length === 1 && !folder ? [[j(dir, all[0][0]), all[0][1]]] : all.map(([n, d]) => [j(dir, base, n), d]);
}

// Files the API won't describe (like quiz uploads) still download from /files/:id/download with the session cookie.
async function cvFile(c, id, name) {
  const f = await cjson(`/api/v1/courses/${c.cid}/files/${id}`).catch(() => cjson(`/api/v1/files/${id}`)).catch(() => null);
  if (f?.url) return [clean(f.display_name), await bytes(f.url)];
  const r = await cget(`/files/${id}/download?download_frd=1`, '*/*');
  const cd = decodeURIComponent(r.headers.get('content-disposition')?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i)?.[1] || '');
  return [clean(cd || name || 'file_' + id), new Uint8Array(await r.arrayBuffer())];
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, ch => `&#${ch.charCodeAt(0)};`);
const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', txt: 'text/plain' };
// Turns every [data-f] element into a working link/viewer for the embedded file it names.
const LOADER = `<script>{const m=new Map;for(const e of document.querySelectorAll('[data-f]')){const s=document.getElementById('b'+e.dataset.f);let u=m.get(s);if(!u){const b=atob(s.textContent),a=new Uint8Array(b.length);for(let i=0;i<b.length;i++)a[i]=b.charCodeAt(i);m.set(s,u=URL.createObjectURL(new Blob([a],{type:s.dataset.type})))}if(e.tagName==='A'){e.href=u;e.download=s.dataset.name}else e.src=u}}</script>`;
const CSS = '<style>body{font:15px/1.5 system-ui,sans-serif;max-width:1000px;margin:24px auto;padding:0 16px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px 8px;text-align:left;vertical-align:top}iframe{width:100%;height:90vh;border:1px solid #ccc}img{max-width:100%}.pre{white-space:pre-wrap}</style>';

// Wrap Canvas HTML as a page. Linked/embedded Canvas files and `attach` ([[relpath, bytes]]) are saved next to it
// and also embedded in the HTML itself (viewer + download link), other links collected.
async function page(c, title, meta, body, { extra = '', attach = [] } = {}) {
  const doc = parse(body || '');
  const out = { files: [], links: [] }, got = new Map(), emb = [];
  const embed = f => (out.files.push(f), emb.push(f) - 1);
  await Promise.all([...doc.querySelectorAll('[href],[src]')].map(async el => {
    const attr = el.hasAttribute('href') ? 'href' : 'src';
    let u; try { u = new URL(el.getAttribute(attr), CV); } catch { return; }
    el.setAttribute(attr, u.href);
    const id = u.origin === CV && u.pathname.match(/\/files\/(\d+)/)?.[1];
    if (id) {
      if (!got.has(id)) got.set(id, cvFile(c, id, el.textContent.trim()).then(([n, d]) => embed([(el.closest('.file-upload-question-holder') ? 'submission/' : '') + n, d])).catch(e => { log(`✗ file ${id} in ${title}: ${e.message}`); out.links.push(u.href); }));
      const i = await got.get(id);
      if (i == null) return;
      if (el.tagName === 'A') el.setAttribute('href', '#f' + i);
      else { el.removeAttribute(attr); el.dataset.f = i; }
    } else if (el.tagName === 'A' && /^https?:$/.test(u.protocol) && !u.href.endsWith('#')) out.links.push(u.href);
  }));
  attach.forEach(embed);
  const files = emb.map(([name, data], i) => {
    const type = MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const view = type === 'application/pdf' ? `<iframe data-f="${i}" title="${esc(name)}"></iframe>` : type.startsWith('image/') ? `<img data-f="${i}" alt="${esc(name)}">` : '';
    return `<section id="f${i}"><h3>${esc(name)}</h3><p><a data-f="${i}">Download</a></p>${view}</section>` +
      `<script type="text/plain" id="b${i}" data-name="${esc(name.split('/').pop())}" data-type="${type}">${b64(data)}</script>`;
  }).join('');
  out.html = `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>${CSS}<h1>${esc(title)}</h1>` +
    (meta.length ? `<p>${meta.map(esc).join(' · ')}</p>` : '') + doc.body.innerHTML + extra +
    (files ? `<h2>Files</h2>${files}${LOADER}` : '');
  return out;
}

// Download Canvas attachments ([{display_name, url}]) as [[dir/name, bytes]]; failures go to links.
async function grab(dir, list, links) {
  return (await Promise.all((list || []).map(a => bytes(a.url).then(d => [dir + clean(a.display_name), d])
    .catch(e => { log(`✗ ${a.display_name}: ${e.message}`); links.push(a.url); })))).filter(Boolean);
}

// Score, rubric and comments, like the assignment page shows them.
function grading(x, s) {
  if (!s) return '';
  const pts = x.points_possible ?? '';
  const info = [
    s.submitted_at && 'Submitted ' + when(s.submitted_at), s.attempt && 'Attempt ' + s.attempt, s.late && 'Late', s.missing && 'Missing',
    s.score != null && `Score ${s.score}/${pts}` + (s.grade && s.grade != s.score ? ` (${s.grade})` : ''), s.excused && 'Excused',
  ].filter(Boolean);
  let h = info.length ? `<h2>Submission</h2><p>${info.map(esc).join(' · ')}</p>` : '';
  if (s.body && !x.quiz_id) h += `<h3>Text entry</h3>${s.body}`;
  if (x.rubric?.length) {
    const ra = s.rubric_assessment || {};
    h += `<h2>Rubric${x.rubric_settings?.title ? ': ' + esc(x.rubric_settings.title) : ''}</h2><table><tr><th>Criteria</th><th>Rating</th><th>Comments</th><th>Points</th></tr>` +
      x.rubric.map(r => {
        const a = ra[r.id] || {}, rating = r.ratings?.find(t => t.id === a.rating_id);
        return `<tr><td>${esc(r.description)}${r.long_description ? `<br><small>${esc(r.long_description)}</small>` : ''}</td>` +
          `<td>${esc(rating?.description)}</td><td class="pre">${esc(a.comments)}</td><td>${esc(a.points ?? '–')} / ${esc(r.points)}</td></tr>`;
      }).join('') + '</table>';
  }
  if (s.submission_comments?.length) h += '<h2>Comments</h2>' + s.submission_comments.map(m =>
    `<p><b>${esc(m.author_name)}</b> ${esc(when(m.created_at))}</p><p class="pre">${esc(m.comment)}</p>`).join('');
  return h;
}

// Classic quiz results (questions, embedded problem files, your uploads) only exist as HTML pages, one per attempt.
// The quiz page loads its attempt list with JS, so the attempt count comes from the API.
async function quizResults(c, qid) {
  const b = `/courses/${c.cid}/quizzes/${qid}`;
  const qs = (await cjson(`/api/v1${b}/submissions`).catch(() => null))?.quiz_submissions || [];
  const n = Math.max(0, ...qs.map(q => q.attempt || 0));
  const parts = await Promise.all(Array.from({ length: n }, async (_, i) => {
    const v = i + 1, d = await chtml(`${b}/history?version=${v}`).catch(e => { log(`✗ quiz attempt ${v}: ${e.message}`); return null; });
    const sub = d && (d.querySelector('.quiz-submission') || d.querySelector('#questions')?.parentElement);
    if (!sub) return '';
    sub.querySelectorAll('script, .move, .links, .al-trigger, .al-options, .original_question_text, .screenreader-only, [style*="display: none"], [style*="display:none"]').forEach(e => e.remove());
    return `<h2>Attempt ${v}</h2>` + sub.innerHTML;
  }));
  return parts.join('');
}

const when = d => d ? new Date(d).toLocaleString() : '';
const ex = {
  async Syllabus(c, x) { return page(c, 'Syllabus', [], x.body); },
  async Pages(c, x) {
    const p = await cjson(`/api/v1/courses/${c.cid}/pages/${encodeURIComponent(x.url)}`);
    return page(c, p.title, [], p.body);
  },
  async Quizzes(c, x) {
    return page(c, x.title, [x.due_at && 'Due ' + when(x.due_at), x.points_possible != null && x.points_possible + ' pts', x.question_count && x.question_count + ' questions',
      (x.unlock_at || x.lock_at) && `Available ${when(x.unlock_at) || '…'} until ${when(x.lock_at) || '…'}`, x.time_limit && x.time_limit + ' min time limit',
      x.allowed_attempts > 0 ? x.allowed_attempts + ' attempt(s) allowed' : x.allowed_attempts === -1 && 'Unlimited attempts', x.html_url].filter(Boolean),
      (x.description ? '<h2>Instructions</h2>' + x.description : '') + await quizResults(c, x.id));
  },
  async Assignments(c, x) {
    const s = await cjson(`/api/v1/courses/${c.cid}/assignments/${x.id}/submissions/self?include[]=rubric_assessment&include[]=submission_comments`).catch(() => null);
    const links = [], attach = [...await grab('submission/', s?.attachments, links),
      ...(await Promise.all((s?.submission_comments || []).map(m => grab('feedback/', m.attachments, links)))).flat()];
    const out = await page(c, x.name, [x.due_at && 'Due ' + when(x.due_at), x.points_possible != null && x.points_possible + ' pts',
      (x.unlock_at || x.lock_at) && `Available ${when(x.unlock_at) || '…'} until ${when(x.lock_at) || '…'}`,
      x.allowed_attempts > 0 && x.allowed_attempts + ' attempt(s) allowed', x.html_url].filter(Boolean),
      (x.description || '') + (x.quiz_id ? await quizResults(c, x.quiz_id) : ''), { extra: grading(x, s), attach });
    out.links.push(...links);
    if (s?.body && !x.quiz_id) out.files.push(['submission/submission.html', `<!doctype html><meta charset="utf-8">${s.body}`]);
    if (s?.url) out.links.push(s.url);
    return out;
  },
  async Discussions(c, x) {
    const v = await cjson(`/api/v1/courses/${c.cid}/discussion_topics/${x.id}/view`).catch(() => null);
    const who = new Map((v?.participants || []).map(p => [p.id, p.display_name]));
    const thread = es => es.map(e => `<div style="margin:12px 0 0 20px"><b>${who.get(e.user_id) || ''}</b> ${when(e.created_at)}${e.deleted ? ' (deleted)' : e.message || ''}${thread(e.replies || [])}</div>`).join('');
    const links = [], attach = await grab('', x.attachments, links);
    const out = await page(c, x.title, [x.author?.display_name, when(x.posted_at), x.html_url].filter(Boolean),
      (x.message || '') + (v?.view?.length ? '<h2>Replies</h2>' + thread(v.view) : ''), { attach });
    out.links.push(...links);
    return out;
  },
  async Files(c, x) {
    if (!x.url) throw new Error('locked');
    return { files: [[clean(x.display_name), await bytes(x.url)]] };
  },
  async Modules(c, m) {
    const items = m.items ?? await call(m.items_url);
    const files = (await Promise.all(items.map(async (it, i) => {
      const n = `${String(i + 1).padStart(2, '0')}_${slug(it.title) || it.type.toLowerCase()}`, b = `/api/v1/courses/${c.cid}`;
      try {
        switch (it.type) {
          case 'File': { const [name, d] = await cvFile(c, it.content_id); return [[`${n.slice(0, 3)}${name}`, d]]; }
          case 'ExternalUrl': case 'ExternalTool': return [[n + '.txt', (it.external_url || it.html_url) + '\n']];
          case 'Page': return place('', n, await ex.Pages(c, { url: it.page_url }));
          case 'Assignment': return place('', n, await ex.Assignments(c, await cjson(`${b}/assignments/${it.content_id}`)));
          case 'Quiz': return place('', n, await ex.Quizzes(c, await cjson(`${b}/quizzes/${it.content_id}`)));
          case 'Discussion': return place('', n, await ex.Discussions(c, await cjson(`${b}/discussion_topics/${it.content_id}`)));
          default: return []; // SubHeader
        }
      } catch (e) { log(`✗ ${m.name} / ${it.title}: ${e.message}`); return [[n + '.txt', it.html_url + '\n']]; }
    }))).flat();
    return { files };
  },
};

ex.Announcements = ex.Discussions;

async function cvRun(job) {
  const picked = job.sel.map(x => x.c);
  await Promise.all(picked.map(load));
  const jobs = jobsOf(job.sel);
  if (!jobs.length) throw new Error('Nothing selected');
  log(`${jobs.length} item(s) across ${picked.length} course(s)`);
  const files = [];
  let done = 0;
  progress(0, jobs.length);
  await Promise.all(jobs.map(async ({ c, s }) => {
    const dir = [fileBase(c), slug(s.cat), s.cat === 'Files' ? s.x.dir : ''].filter(Boolean).join('/');
    try {
      const out = place(dir, fileBase(c, subOf(s)), await ex[s.cat](c, s.x), s.cat === 'Modules');
      files.push(...out); log(`✓ ${s.cat}: ${subOf(s)}`);
    } catch (e) { log(`✗ ${s.cat}: ${subOf(s)}: ${e.message}`); }
    progress(++done, jobs.length);
  }));
  if (!files.length) throw new Error('Nothing downloaded');
  progress(0, 0, 'Zipping…');
  const top = 'canvas_export_' + stamp(new Date());
  const enc = new TextEncoder(), seen = new Set();
  const named = files.map(([n, d]) => {
    let name = `${top}/${n}`;
    for (let i = 2; seen.has(name); i++) name = `${top}/${n}`.replace(/(\.[^./]*)?$/, ` (${i})$1`);
    seen.add(name);
    return [name, typeof d === 'string' ? enc.encode(d) : d];
  });
  const blob = new Blob([zip(named)], { type: 'application/zip' });
  Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: top + '.zip' }).click();
  log(`Done: ${named.length} file(s), ${(blob.size / 1e6).toFixed(1)} MB`);
}
