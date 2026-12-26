// Shared with the CLI VM. Keep this parser self-contained.
export function parseSnapshotLine(line: string) {
  const ref = /(?:@|ref=)(\d+)/.exec(line)?.[1];
  const role = /(?:role[:=]"?|\b)(button|link|textbox|checkbox|dialog|form|alertdialog|region|group|banner|input)\b/i.exec(line)?.[1]?.toLowerCase();
  const name = /(?:name=|\b(?:button|link|textbox|checkbox|dialog|form)\s+)["']([^"']+)["']/i.exec(line)?.[1]
    ?? line.replace(/@\d+|\[ref=\d+\]|^\s*[-*]\s*|\b(?:button|link|textbox|checkbox)\b/gi, "").trim();
  const selector = /(?:css[:=]|selector=["']?)([^\s"']+)/.exec(line)?.[1];
  return { ref: ref && `@${ref}`, role, name, selector };
}

// Runs in the CLI's fresh Node VM. INPUT carries all request data.
export const EGO_SCRIPT = String.raw`
const { action, savedSpaceId, spaceName, timeoutMs: timeout } = INPUT;
const { createHash } = await import('node:crypto');
const digest = text => createHash('sha256').update(text).digest('hex');
const empty = { spaceId: null, pageLabel: null };
let task, dispatched = false;
function diagnostic(e) {
  const s = (String(e?.code) + ' ' + String(e)).replaceAll('_', ' ');
  if (/delegated|user.*control|control.*user|not.*control|lost control|control (?:lost|taken)|inactive|unassigned/i.test(s)) return 'USER_CONTROL：控制权已变更，请停止操作，等待用户确认后再 resume。';
  if (/dialog|modal.*block/i.test(s)) return 'DIALOG_BLOCKED：请 hand_off 让用户处理对话框。';
  if (/ambiguous|multiple (?:actionable )?(?:matches|elements)|strict mode|(?:matched|resolved to) (?:[2-9]|\d{2,}) (?:elements|nodes)/i.test(s)) return 'AMBIGUOUS_SELECTOR：匹配多项，请重新 snapshot 并使用唯一 @引用。';
  if (/invalid.*(?:selector|css)|selector.*invalid|not a valid selector|syntaxerror|unsupported selector/i.test(s)) return 'INVALID_SELECTOR：请检查选择器语法，或从快照选择 @引用。';
  if (/not[_ ]found|no (?:element|node|match)|did not match|matched 0|stale|unknown ref|could not find/i.test(s)) return 'SELECTOR_NOT_FOUND：未找到目标，请更新 snapshot 或等待页面加载。';
  if (/page evaluation timed out|unresponsive/i.test(s)) return 'EGO_PAGE_UNRESPONSIVE：页面无响应，请先检查当前页面。';
  if (/timed?[_ ]?out|deadline|SIGTERM/i.test(s)) return action === 'navigate' ? 'NAVIGATION_TIMEOUT：导航超时，请检查网络或增加 timeoutMs。' : 'TIMEOUT：等待超时，请检查当前页面和目标。';
  if (/navigation|net::|ERR /i.test(s) || action === 'navigate') return 'NAVIGATION_FAILED：导航失败，请检查网址和网络连接。';
  return 'BROWSER_ERROR：请用 tabs 检查页面标签和控制权，再读取快照。';
}

// Self-contained: evaluate serializes the callback, not its closure.
function readDocument(selector) {
  const hidden = 'script,style,noscript,svg,template,[hidden],[aria-hidden=true],.skeleton,[role=progressbar]';
  const chrome = 'nav,aside,body>header,body>footer,[role=navigation],[role=banner],[role=complementary],.sidebar,.sidebar-wrapper,.sidebar-container';
  const roots = [document];
  for (const root of roots) for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  const all = css => roots.flatMap(root => [...root.querySelectorAll(css)]);
  const skip = el => {
    if (el.matches(hidden) || (!selector && el.matches(chrome))) return true;
    const style = getComputedStyle(el);
    return style.display === 'none' || style.visibility === 'hidden';
  };
  const parent = el => el.parentElement ?? el.getRootNode().host;
  const visible = el => {
    for (let n = el; n; n = parent(n)) if (skip(n)) return false;
    return true;
  };
  const clean = root => {
    const parts = [];
    const walk = node => {
      if (node.nodeType === 3) { parts.push(node.nodeValue || ''); return; }
      if (node.nodeType !== 1 || skip(node)) return;
      if (node.tagName === 'BR') { parts.push('\n'); return; }
      if (node.tagName === 'PRE') { parts.push('\n', node.innerText ?? node.textContent, '\n'); return; }
      const block = /^(P|DIV|SECTION|ARTICLE|LI|H[1-6]|TR|BLOCKQUOTE|MAIN|HEADER|FOOTER)$/.test(node.tagName);
      if (block) parts.push('\n');
      const assigned = node.tagName === 'SLOT' ? node.assignedNodes({ flatten: true }) : [];
      for (const child of assigned.length ? assigned : (node.shadowRoot ?? node).childNodes) walk(child);
      if (block) parts.push('\n');
      if (node.tagName === 'TD' || node.tagName === 'TH') parts.push(' ');
    };
    walk(root);
    return parts.join('').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  };
  let text;
  if (selector) {
    let matches;
    try { matches = all(selector); } catch { return { invalid: true }; }
    if (!matches.length) return { missing: true };
    text = matches.filter(visible).map(clean).filter(Boolean).join('\n\n---\n\n');
  } else {
    // Keep non-article content (READMEs, search results and introductions) alongside comment cards.
    const posts = all('.topic-post .cooked, article[data-post-id] .cooked').filter(visible);
    if (posts.length) text = posts.map(clean).filter(Boolean).join('\n\n---\n\n');
    const main = all('main,[role=main],#main-content').find(visible) ?? all('#content').find(visible);
    if (!text && main) text = clean(main);
    if (!text && !main) {
      const articles = all('article').filter(visible);
      const body = clean(document.body ?? document.documentElement);
      const article = articles.length === 1 ? clean(articles[0]) : '';
      text = article.length >= body.length / 2 ? article : body;
    }
  }
  return { text: text.slice(0, 120000), sourceTruncated: text.length > 120000, busy: !!document.querySelector?.('main[aria-busy=true],[role=main][aria-busy=true]') };
}
async function extract(page, selector) {
  const deadline = Date.now() + Math.min(timeout / 2, 1800);
  for (;;) {
    const result = await page.evaluate(readDocument, selector ?? null);
    if (result.invalid) return { error: 'INVALID_SELECTOR：extract 需要合法 CSS，例如 main 或 .cooked，不接受 @引用。' };
    const loading = !result.text || /^(?:loading|加载中|正在加载|请稍候)[.…\s]*$/i.test(result.text);
    if (!loading && !result.busy && (selector || result.text.length >= 60)) return result;
    if (Date.now() >= deadline) {
      if (result.missing) return { error: 'SELECTOR_NOT_FOUND：没有匹配的元素，请检查 CSS 或等待页面渲染。' };
      if (loading) return { text: '', hint: '页面尚无可读正文。请等待后 extract，或用 snapshot 检查登录/验证提示。' };
      if (result.busy) result.hint = '页面仍在加载，稍后可重新 extract。';
      return result;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
// Capture semantics, never field values. A duplicate name must not obscure a sensitive form.
function readControls() {
  const describe = el => el ? [el.id, el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('action'),
    el.querySelector('input[type=password],input[autocomplete=one-time-code]') && 'password',
    el.querySelector('input[autocomplete^="cc-"]') && 'payment',
    el.querySelector('legend,h1,h2,h3,[role=heading]')?.textContent?.slice(0, 120)].filter(Boolean).join(' ') : '';
  const nodes = document.querySelectorAll('button,a[href],input,select,textarea,[role=button],[role=checkbox]');
  return Array.from(nodes).slice(0, 1500).map(el => {
    const role = el.getAttribute('role') || ({ A: 'link', BUTTON: 'button', INPUT: 'textbox' })[el.tagName] || el.localName;
    const name = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')?.split(/\s+/).map(id => document.getElementById(id)?.textContent).join(' ')
      || el.labels?.[0]?.textContent || el.innerText || el.title || el.placeholder || '';
    const form = el.form || el.closest('form,[role=form]');
    const container = el.closest('dialog,[role=dialog],[role=alertdialog],[aria-modal=true]');
    return { role, name: name.trim().slice(0, 240), selector: el.id ? '#' + CSS.escape(el.id) : undefined,
      form: [el.getAttribute('type'), el.getAttribute('autocomplete'), describe(form)].filter(Boolean).join(' '),
      container: container ? 'dialog ' + describe(container) : '' };
  });
}

async function run() {
  const spaces = await listTaskSpaces();
  const entry = spaces.find(s => s.name === spaceName && (savedSpaceId == null || s.id === savedSpaceId));
  if (!entry) {
    if (spaces.some(s => s.name === spaceName)) return { error: '空间标识不匹配，未接管其他任务空间。' };
    if (action === 'close') return { ...empty, closed: true };
    if (action === 'tabs') return { ...empty, tabs: [] };
    if (action === 'hand_off') return { error: '当前会话没有打开中的浏览器任务空间。' };
    if (action === 'resume') return { error: '当前会话没有可恢复的浏览器任务空间。' };
    if (action !== 'navigate') return { error: '请先使用 browser_read(action="navigate", url=...) 打开网页。' };
    task = await createTaskSpace(spaceName);
  } else if (entry.ownership === 'agentDelegatedToUser') {
    if (action === 'hand_off') return { spaceId: entry.id, pageLabel: INPUT.pageLabel ?? null, handedOff: true, reason: INPUT.reason };
    if (action !== 'resume') return { spaceId: entry.id, error: '浏览器控制权已移交，请等用户确认或明确要求你代为关闭弹窗/操作后，调用 browser_act(action="resume") 拿回控制权。' };
    task = await takeOverTaskSpace(entry.id);
  } else if (entry.ownership === 'agent') {
    if (action === 'resume') return { error: '当前空间未移交，请用 tabs 或 snapshot 检查页面，无需 resume。' };
    task = await useTaskSpace(entry.id);
  } else {
    return { error: 'USER_CONTROL：该空间不受助理控制，未接管。请用户确认后重新 navigate。', detached: entry.ownership === 'user' };
  }
  const spaceId = task.spaceId;
  if (action === 'close') {
    await task.finish({ keep: INPUT.keepPages ?? [] });
    return { ...empty, closed: true };
  }
  if (action === 'tabs') {
    const tabs = (await task.tabs()).map(t => ({ label: t.label ?? null, title: t.title ?? '', url: t.url ?? '', active: !!t.active, openedBy: t.openedBy }));
    return { spaceId, pageLabel: tabs.find(t => t.active)?.label ?? null, tabs };
  }
  if (action === 'hand_off') {
    let tabInfo = {};
    try {
      const tabs = await task.tabs();
      const targetLabel = INPUT.pageLabel ?? INPUT.savedPageLabel ?? null;
      const target = targetLabel ? tabs.find(t => t.label === targetLabel) : tabs.find(t => t.active) ?? tabs[0];
      if (!target) return { spaceId, error: '交接目标页面不存在。' };
      const isWebUrl = typeof target.url === 'string' && /^https?:\/\//i.test(target.url);
      tabInfo = {
        pageLabel: target.label ?? targetLabel ?? null,
        ...(isWebUrl ? { url: target.url } : {}),
        ...(isWebUrl && target.title ? { title: target.title } : {}),
      };
    } catch (e) { return { spaceId, error: diagnostic(e) }; }
    await task.handOff();
    return { spaceId, pageLabel: INPUT.pageLabel ?? INPUT.savedPageLabel ?? null, ...tabInfo, handedOff: true, reason: INPUT.reason };
  }
  const pages = await task.pages();
  let page;
  if (action === 'resume' && !INPUT.pageLabel) {
    const userPage = task.userPage();
    const active = userPage ?? (await task.tabs()).find(t => t.active)?.page;
    if (active) page = active.label ? pages.find(p => p.label === active.label) : await task.adopt(active);
  }
  const label = INPUT.pageLabel ?? (entry && action !== 'resume' ? INPUT.savedPageLabel : null);
  page ??= label ? pages.find(p => p.label === label) : pages[0];
  if (!page) return { spaceId, error: '找不到指定页面，请用 tabs 检查可用标签：' + (pages.map(p => p.label).join(', ') || '无') };
  const pageLabel = page.label;
  const info = async () => ({ spaceId, pageLabel, title: await page.title(), url: await page.url() });
  if (typeof page.info === 'function' && (await page.info()).dialog) {
    return { spaceId, pageLabel, error: 'DIALOG_BLOCKED：请 hand_off 让用户处理对话框。' };
  }
  if (action === 'screenshot') {
    await page.screenshot({ path: INPUT.saveScreenshotPath });
    return await info();
  }
  if (action === 'extract') {
    const result = await extract(page, INPUT.selector);
    return { ...await info(), ...result };
  }
  if (action === 'snapshot' && INPUT.scope === 'subtree' && !/^@\d+$/.test(INPUT.root ?? '')) return { error: '子树快照需要 root（例如 @12）。' };
  if (INPUT.expectedPageVersion != null || INPUT.expectedSnapshot != null) {
    const current = await page.snapshot(INPUT.expectedScope);
    const stale = INPUT.expectedPageVersion != null ? digest(current) !== INPUT.expectedPageVersion : current !== INPUT.expectedSnapshot;
    if (stale || (INPUT.expectedUrl && await page.url() !== INPUT.expectedUrl))
      return { spaceId, pageLabel, error: 'STALE_SNAPSHOT：页面已变化，请重新 snapshot。' };
  }
  let receipt;
  const pointer = INPUT.label ? { label: INPUT.label } : {};
  switch (action) {
    case 'navigate': await page.goto(INPUT.url, { timeout }); break;
    case 'click': receipt = await page.click(INPUT.selector, { ...pointer, timeout }); break;
    case 'fill': receipt = await page.fill(INPUT.selector, INPUT.value, { timeout }); break;
    case 'press': receipt = INPUT.selector ? await page.press(INPUT.selector, INPUT.value, { timeout }) : await page.keyboard.press(INPUT.value); break;
    case 'select': {
      const option = INPUT.selectBy === 'label' ? { label: INPUT.value } : INPUT.selectBy === 'value' ? { value: INPUT.value }
        : INPUT.selectBy === 'index' ? { index: Number(INPUT.value) } : INPUT.value;
      receipt = await page.selectOption(INPUT.selector, option, { timeout }); break;
    }
    case 'scroll': {
      const point = await page.evaluate(() => ({ x: Math.floor(innerWidth / 2), y: Math.floor(innerHeight / 2) }));
      await page.mouse.move(point.x, point.y, pointer);
      receipt = await page.mouse.wheel(0, INPUT.scrollDeltaY ?? 600, pointer); break;
    }
  }
  dispatched = ['click','fill','press','select','scroll'].includes(action);
  const popups = receipt?.popups?.map(({ label }) => ({ label }));
  if (receipt?.dialog) return { spaceId, pageLabel, popups, dialog: receipt.dialog };
  if (INPUT.waitForSelector) await page.waitForSelector(INPUT.waitForSelector, { state: 'visible', timeout });
  if (INPUT.waitForUrl) await page.waitForURL(INPUT.waitForUrl, { timeout });
  const preview = action === 'navigate' || action === 'resume';
  let content = {};
  if (preview) {
    try { content = await extract(page); }
    catch (e) { content = { hint: diagnostic(e) }; }
  }
  let snapshot;
  if (action === 'snapshot' && INPUT.scope === 'full_page') snapshot = await page.snapshot({ scope: 'full_page' });
  else if (action === 'snapshot' && INPUT.scope === 'subtree') snapshot = await page.snapshot({ scope: 'subtree', root: INPUT.root });
  else if (preview || INPUT.includeSnapshot !== false) {
    try { snapshot = await page.snapshot(); }
    catch (e) {
      if (!content.text && !popups?.length) throw e;
      content.hint = diagnostic(e);
    }
  }
  const pageVersion = snapshot == null ? undefined : digest(snapshot);
  const contentVersion = snapshot == null ? undefined : digest(snapshot.replace(/(@|ref=)\d+/g, '$1'));
  const snapshotLimit = 120000;
  const elements = snapshot && /@\d+|ref=\d+/.test(snapshot) ? await page.evaluate(readControls, null) : undefined;
  const snapshotTruncated = snapshot?.length > snapshotLimit;
  if (snapshot) {
    const parseLine = ${parseSnapshotLine};
    const seen = new Set(), ambiguous = new Set();
    const cssKey = selector => selector?.trim().replace(/^css[:=]/, '');
    const dom = new Map();
    for (const el of elements ?? []) {
      const key = cssKey(el.selector);
      if (!key) continue;
      if (dom.has(key)) ambiguous.add(key);
      dom.set(key, el);
    }
    for (const line of snapshot.split('\n')) {
      const { ref, selector: rawSelector, name, role } = parseLine(line);
      const selector = cssKey(rawSelector);
      if (!ref && !selector && !role) continue;
      const el = dom.get(selector);
      if (el && (el.name !== name || (el.role && role && el.role !== role))) ambiguous.add(selector);
      for (const key of [ref, selector, name && 'text="' + name + '"', role && name && 'role:' + role + '[name="' + name + '"]']) {
        if (!key) continue;
        if (seen.has(key)) ambiguous.add(key);
        else seen.add(key);
      }
    }
    if (ambiguous.size) content.ambiguousTargets = [...ambiguous];
  }
  if (snapshotTruncated) {
    const end = snapshot.lastIndexOf('\n', snapshotLimit - 1) + 1;
    snapshot = snapshot.slice(0, end);
    content.sourceTruncated = true;
  }
  return { ...await info(), pageVersion, contentVersion, elements, snapshot, snapshotTruncated, ...content, popups };
}
const result = await run().catch(e => ({ spaceId: task?.spaceId, error: diagnostic(e), dispatched }));
console.log('__PA_BROWSER_JSON__:' + JSON.stringify(result));
`;
