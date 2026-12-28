// This script runs on the customer's origin. Keep options out of markup,
// styles and URLs, and send the form only to the script's own endpoint.
(() => {
  const endpoint = new URL(document.currentScript.src);
  const options = endpoint.searchParams;
  const text = (key, fallback) => options.get(key) ?? fallback;
  const dialog = document.createElement('dialog');
  dialog.lang = text('lang', 'en');
  dialog.setAttribute('aria-label', text('title', 'Something went wrong'));
  dialog.style.cssText = `box-sizing:border-box;width:min(30rem,94vw);max-height:90dvh;padding:clamp(16px,5vw,32px);
    border:1px solid GrayText;border-radius:12px;background:Canvas;color:CanvasText;overflow-wrap:anywhere;
    font:16px/1.45 system-ui,sans-serif;box-shadow:0 0 0 100vmax #10182888;`;
  const theme = options.get('theme');
  dialog.style.colorScheme = ['dark', 'light'].includes(theme) ? theme : 'light dark';
  function add(parent, tag, content, style) {
    const node = document.createElement(tag);
    node.textContent = content;
    node.style.cssText = style;
    parent.append(node);
    return node;
  }
  add(dialog, 'h2', dialog.getAttribute('aria-label'), 'margin:0 0 8px;font:600 23px/1.25 system-ui;color:inherit');
  const intro = add(dialog, 'p', [text('subtitle', 'Your report helps us find the cause.'), text('subtitle2', '')].join(' '), 'margin:0 0 20px;color:inherit');
  const form = add(dialog, 'form', '', 'margin:0;display:grid;gap:16px');
  function field(name, label, limit, multiline = false) {
    const wrapper = add(form, 'label', label, 'display:grid;gap:6px;font-weight:600;color:inherit');
    const input = add(wrapper, multiline ? 'textarea' : 'input', '', `font:400 16px/1.5 system-ui;box-sizing:border-box;
      min-width:0;width:100%;padding:9px 12px;border:1px solid GrayText;border-radius:6px;background:Field;color:FieldText`);
    input.name = name;
    input.required = true;
    input.maxLength = limit;
    if (multiline) input.rows = 4;
    else input.value = text(name, '').slice(0, limit);
    return input;
  }
  const first = field('name', text('labelName', 'Name'), 128);
  field('email', text('labelEmail', 'Email'), 75).type = 'email';
  field('comments', text('labelComments', 'What happened?'), 4096, true);
  const status = add(form, 'div', '', 'font-weight:500');
  status.setAttribute('role', 'status');
  const actions = add(form, 'div', '', 'display:flex;justify-content:flex-end;gap:12px;flex-wrap:wrap');
  const button = 'padding:10px 16px;font:600 16px/1.4 system-ui;cursor:pointer;border-radius:6px;border:1px solid GrayText;';
  const close = add(actions, 'button', text('labelClose', 'Close'), button + 'background:Canvas;color:CanvasText');
  close.type = 'button';
  close.onclick = () => dialog.close();
  const send = add(actions, 'button', text('labelSubmit', 'Send feedback'), button + 'background:#175ac0;color:white;border-color:transparent');
  dialog.onclose = () => {
    dialog.remove();
    window.postMessage('__sentry_reportdialog_closed__', location.origin);
  };
  dialog.onkeydown = event => {
    if (event.key !== 'Tab') return;
    const start = first.disabled ? close : first;
    const end = send.disabled ? close : send;
    if (event.target === (event.shiftKey ? start : end)) {
      event.preventDefault();
      (event.shiftKey ? end : start).focus();
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.disabled) return;
    send.disabled = true;
    try {
      const response = await fetch(endpoint, { method: 'POST', credentials: 'omit', redirect: 'error', body: new URLSearchParams(new FormData(form)) });
      if (response.ok) {
        for (const field of form.querySelectorAll('label')) field.remove();
        first.disabled = true;
        intro.remove();
        send.remove();
        status.textContent = text('successMessage', 'Thank you. Your feedback was sent.');
        close.focus();
        return;
      }
      status.textContent = text('errorFormEntry', 'Check your name, email and description.');
    } catch {
      status.textContent = text('errorGeneric', 'Could not send feedback. Please try again.');
    }
    send.disabled = false;
  };
  document.body.append(dialog);
  dialog.showModal();
})();
