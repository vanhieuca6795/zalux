/*
 * plugins/zalux/za-crm-ui.js — Zalux CRM + Agent panel (glass lens UI).
 * Data is stored locally by the main-process AgentStore; no outbound network calls.
 */
(function () {
  'use strict';
  if (typeof location === 'undefined' || !location.pathname.endsWith('/pc-dist/index.html')) return;
  if (window.__zaluxCrmMounted) return;
  window.__zaluxCrmMounted = true;

  const crm = window.zaCrm;
  const agent = window.zaAgent;
  if (!crm || !agent) return;

  const NOISE_URL = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160">' +
      '<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" stitchTiles="stitch"/></filter>' +
      '<rect width="100%" height="100%" filter="url(#n)" opacity="0.06"/></svg>'
  );

  const STATUS_LABELS = { todo: 'Cần làm', doing: 'Đang làm', done: 'Hoàn tất' };
  const ICONS = {
    tab: '<svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5h16v11H4z"/><path d="M8 10h8M8 13.5h5"/><path d="M9 20h6"/></svg>',
    close: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    search: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>',
    note: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4.5h14v15H5z"/><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4"/></svg>',
    refresh: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 10-2.3 6.2"/><path d="M20 5v6h-6"/></svg>',
  };

  const state = {
    open: false,
    view: 'crm',
    query: '',
    contacts: [],
    contactsState: 'idle',
    contactsError: '',
    selectedConvId: '',
    selected: null,
    notes: [],
    notesState: 'idle',
    notesError: '',
    editingNoteId: null,
    editDraft: null,
    reports: [],
    reportsState: 'idle',
    reportsError: '',
    reportGenerating: false,
    status: null,
    statusError: '',
    addContactOpen: false,
    currentConv: '',
    notesBusy: false,
    contactBusy: false,
  };

  let dialog = null;
  let refs = null;
  let tabEl = null;
  let fabEl = null;
  let lastTrigger = null;
  let statusTimer = null;
  let searchTimer = null;
  let toastTimer = null;
  let styleInstalled = false;
  let installTimer = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function pad2(n) {
    return n < 10 ? `0${n}` : String(n);
  }

  function fmtDateTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '';
    return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '';
    return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
  }

  function dateInputToTs(value) {
    if (!value) return null;
    const d = new Date(`${value}T23:59:59`);
    const t = d.getTime();
    return Number.isFinite(t) ? t : null;
  }

  function tsToDateInput(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 1).toUpperCase();
    return (parts[0].slice(0, 1) + parts[parts.length - 1].slice(0, 1)).toUpperCase();
  }

  function installStyle() {
    if (styleInstalled || document.getElementById('za-crm-style')) {
      styleInstalled = true;
      return;
    }
    const st = document.createElement('style');
    st.id = 'za-crm-style';
    st.textContent = `
      #za-crm-tab { appearance: none; background: transparent; border: 0; font: inherit; color: inherit; cursor: pointer; }
      #za-crm-tab .mmi-icon-wr svg { display: block; width: 25px; height: 25px; }
      #za-crm-tab.selected { color: #0b66d8; }

      #za-crm-fab {
        position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
        display: inline-flex; align-items: center; justify-content: center;
        min-width: 48px; height: 48px; padding: 0 16px; border-radius: 14px;
        color: #f0f5fc; font: 600 14px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
        background: rgba(9, 16, 26, 0.72);
        -webkit-backdrop-filter: blur(18px) saturate(170%);
        backdrop-filter: blur(18px) saturate(170%);
        border: 1px solid rgba(255, 255, 255, 0.18);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45), inset 1px 1px 0 rgba(255, 255, 255, 0.28);
        cursor: pointer;
      }
      #za-crm-fab[hidden] { display: none !important; }

      #za-crm-dialog {
        --zc-text: #f0f5fc;
        --zc-muted: #b9c9dc;
        --zc-faint: #c4d2e2;
        --zc-accent: #82bdff;
        --zc-accent-strong: #0b66d8;
        --zc-accent-strong-hover: #1274ec;
        --zc-panel: rgba(9, 15, 25, 0.84);
        --zc-panel-raised: rgba(18, 29, 45, 0.92);
        --zc-panel-hover: rgba(28, 43, 64, 0.95);
        --zc-border: rgba(255, 255, 255, 0.1);
        --zc-border-strong: rgba(255, 255, 255, 0.2);
        --zc-danger: #ffb0b8;
        --zc-ok: #8ce3b0;
        --zc-warn: #ffd58a;
        --zc-focus: #9ccbff;
        --zc-radius: 20px;
        --zc-radius-inner: 12px;
        --zc-ease: cubic-bezier(0.2, 0, 0, 1);
        position: fixed;
        inset: 0;
        margin: auto;
        width: min(1080px, 94vw);
        height: min(720px, 90vh);
        max-width: none;
        max-height: calc(100vh - 16px);
        padding: 0;
        border: 0;
        border-radius: var(--zc-radius);
        color: var(--zc-text);
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Noto Sans Vietnamese", sans-serif;
        font-size: 14px;
        line-height: 1.5;
        background:
          radial-gradient(120% 130% at 6% -10%, rgba(74, 150, 255, 0.15), transparent 56%),
          radial-gradient(90% 120% at 100% 0%, rgba(48, 196, 186, 0.09), transparent 58%),
          rgba(8, 13, 22, 0.8);
        -webkit-backdrop-filter: blur(22px) saturate(170%) brightness(0.94);
        backdrop-filter: blur(22px) saturate(170%) brightness(0.94);
        box-shadow:
          0 16px 28px rgba(0, 0, 0, 0.48),
          0 2px 8px rgba(0, 0, 0, 0.22),
          inset 1px 1px 0 rgba(255, 255, 255, 0.34),
          inset -1px -1px 0 rgba(255, 255, 255, 0.08);
        overflow: hidden;
        box-sizing: border-box;
      }
      #za-crm-dialog[hidden] { display: none !important; }
      #za-crm-dialog[open] { display: flex; flex-direction: column; }
      #za-crm-dialog::backdrop { background: rgba(3, 7, 13, 0.5); }
      #za-crm-dialog, #za-crm-dialog * { box-sizing: border-box; }
      #za-crm-dialog [hidden] { display: none !important; }
      #za-crm-dialog::after {
        content: "";
        position: absolute; inset: 0; border-radius: inherit; pointer-events: none; z-index: 0;
        background:
          linear-gradient(180deg, rgba(255, 255, 255, 0.1), rgba(255, 255, 255, 0) 24%),
          url("${NOISE_URL}");
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12);
        opacity: 0.9;
      }
      #za-crm-dialog > * { position: relative; z-index: 1; }
      .zc-sr-only {
        position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
        overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0;
      }
      .zc-dialog :focus-visible { outline: 2px solid var(--zc-focus); outline-offset: 2px; }

      .zc-header {
        display: flex; align-items: center; justify-content: space-between; gap: 16px;
        padding: 16px 20px; border-bottom: 1px solid var(--zc-border);
        background: rgba(6, 11, 18, 0.45);
        flex-wrap: wrap;
      }
      .zc-heading { display: flex; align-items: center; gap: 12px; min-width: 0; }
      .zc-brandmark {
        width: 38px; height: 38px; border-radius: 12px; flex: 0 0 auto;
        display: grid; place-items: center; color: #dcecff;
        background: rgba(11, 62, 130, 0.92);
        box-shadow: inset 1px 1px 0 rgba(255, 255, 255, 0.3), 0 4px 12px rgba(0, 0, 0, 0.3);
      }
      .zc-brandmark svg { width: 20px; height: 20px; }
      .zc-title { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: 0.005em; line-height: 1.25; }
      .zc-sub { margin: 2px 0 0; color: var(--zc-muted); font-size: 12.5px; line-height: 1.35; }
      .zc-head-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .zc-segmented {
        display: inline-flex; align-items: center; gap: 2px; padding: 3px;
        border-radius: 12px; background: rgba(5, 10, 17, 0.55);
        border: 1px solid var(--zc-border);
      }
      .zc-seg {
        appearance: none; border: 0; background: transparent; color: var(--zc-muted);
        font: inherit; font-size: 13px; font-weight: 600; line-height: 1;
        min-height: 32px; padding: 0 14px; border-radius: 9px; cursor: pointer;
      }
      .zc-seg:hover { color: var(--zc-text); background: rgba(255, 255, 255, 0.06); }
      .zc-seg[aria-selected="true"] {
        color: #f4f9ff; background: rgba(11, 102, 216, 0.9);
        box-shadow: inset 1px 1px 0 rgba(255, 255, 255, 0.25), 0 2px 8px rgba(0, 0, 0, 0.3);
      }
      .zc-icon-btn {
        appearance: none; display: inline-grid; place-items: center;
        width: 36px; height: 36px; padding: 0; border-radius: 10px; cursor: pointer;
        color: var(--zc-text); background: rgba(255, 255, 255, 0.06);
        border: 1px solid var(--zc-border);
      }
      .zc-icon-btn:hover { background: rgba(255, 255, 255, 0.12); border-color: var(--zc-border-strong); }

      .zc-body { flex: 1 1 auto; min-height: 0; display: flex; }
      .zc-panel { flex: 1 1 auto; min-height: 0; width: 100%; }
      .zc-crm-grid {
        display: grid; grid-template-columns: minmax(250px, 310px) minmax(0, 1fr);
        min-height: 0; height: 100%;
      }
      .zc-sidebar {
        display: flex; flex-direction: column; min-height: 0; padding: 14px;
        gap: 10px; border-right: 1px solid var(--zc-border);
        background: rgba(7, 12, 20, 0.42);
      }
      .zc-search-row { display: flex; gap: 8px; align-items: center; }
      .zc-input-wrap {
        position: relative; flex: 1 1 auto; min-width: 0; display: flex; align-items: center;
      }
      .zc-input-wrap svg { position: absolute; inset-inline-start: 10px; color: var(--zc-faint); pointer-events: none; }
      .zc-input-wrap input { padding-inline-start: 32px; }

      #za-crm-dialog label { color: var(--zc-muted); font-size: 12px; font-weight: 600; }
      #za-crm-dialog input[type="text"], #za-crm-dialog input[type="search"], #za-crm-dialog input[type="tel"], #za-crm-dialog input[type="date"], #za-crm-dialog textarea, #za-crm-dialog select {
        width: 100%; min-width: 0;
        font: inherit; font-size: 13.5px; line-height: 1.4; color: var(--zc-text);
        background: rgba(4, 9, 16, 0.62);
        border: 1px solid var(--zc-border);
        border-radius: 10px;
        padding: 8px 10px;
        min-height: 36px;
      }
      #za-crm-dialog textarea { resize: vertical; min-height: 64px; }
      #za-crm-dialog input::placeholder, #za-crm-dialog textarea::placeholder { color: var(--zc-faint); }
      #za-crm-dialog input:hover, #za-crm-dialog textarea:hover, #za-crm-dialog select:hover { border-color: var(--zc-border-strong); }
      #za-crm-dialog input:focus-visible, #za-crm-dialog textarea:focus-visible, #za-crm-dialog select:focus-visible {
        outline: 2px solid var(--zc-focus); outline-offset: 1px; border-color: transparent;
      }
      #za-crm-dialog select { appearance: auto; }
      #za-crm-dialog input[type="date"] { color-scheme: dark; }

      .zc-btn {
        appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        min-height: 36px; padding: 0 12px; border-radius: 10px;
        font: inherit; font-size: 13px; font-weight: 600; line-height: 1;
        cursor: pointer; white-space: nowrap; color: var(--zc-text);
        background: rgba(255, 255, 255, 0.07);
        border: 1px solid var(--zc-border);
      }
      .zc-btn:hover { background: rgba(255, 255, 255, 0.13); border-color: var(--zc-border-strong); }
      .zc-btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .zc-btn-primary {
        color: #ffffff; background: var(--zc-accent-strong);
        border-color: rgba(255, 255, 255, 0.16);
        box-shadow: inset 1px 1px 0 rgba(255, 255, 255, 0.2);
      }
      .zc-btn-primary:hover { background: var(--zc-accent-strong-hover); }
      .zc-btn-quiet { background: transparent; }
      .zc-btn-danger { color: var(--zc-danger); background: transparent; border-color: rgba(255, 176, 184, 0.24); }
      .zc-btn-danger:hover { background: rgba(255, 120, 134, 0.14); border-color: rgba(255, 176, 184, 0.4); }
      .zc-btn.is-busy::after {
        content: ""; width: 12px; height: 12px; border-radius: 50%;
        border: 2px solid rgba(255, 255, 255, 0.35); border-top-color: #ffffff;
      }

      .zc-add-form, .zc-contact-form, .zc-note-form {
        display: flex; flex-direction: column; gap: 8px;
        padding: 12px; border-radius: var(--zc-radius-inner);
        background: var(--zc-panel); border: 1px solid var(--zc-border);
      }
      .zc-add-form { gap: 6px; }
      .zc-form-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
      .zc-error { margin: 0; color: var(--zc-danger); font-size: 12.5px; line-height: 1.4; }

      .zc-state {
        display: flex; flex-direction: column; align-items: flex-start; gap: 10px;
        padding: 14px; border-radius: var(--zc-radius-inner);
        color: var(--zc-muted); font-size: 13px;
        background: rgba(255, 255, 255, 0.03); border: 1px dashed var(--zc-border);
      }
      .zc-state strong { color: var(--zc-text); font-weight: 600; }
      .zc-skeleton-list { display: flex; flex-direction: column; gap: 8px; padding: 4px 0; }
      .zc-skeleton {
        height: 54px; border-radius: var(--zc-radius-inner);
        background: rgba(255, 255, 255, 0.055); border: 1px solid var(--zc-border);
      }

      .zc-contact-list, .zc-notes-list, .zc-report-list { list-style: none; margin: 0; padding: 0; }
      .zc-contact-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; padding-inline-end: 2px; }
      .zc-contact {
        width: 100%; display: flex; align-items: center; gap: 10px; text-align: start;
        padding: 8px 10px; border-radius: var(--zc-radius-inner);
        color: var(--zc-text); font: inherit; cursor: pointer;
        background: transparent; border: 1px solid transparent;
      }
      .zc-contact:hover { background: rgba(255, 255, 255, 0.06); }
      .zc-contact.is-selected {
        background: rgba(11, 102, 216, 0.2); border-color: rgba(130, 189, 255, 0.34);
        box-shadow: inset 1px 1px 0 rgba(255, 255, 255, 0.08);
      }
      .zc-avatar {
        width: 32px; height: 32px; flex: 0 0 auto; border-radius: 50%;
        display: grid; place-items: center;
        font-size: 12px; font-weight: 700; color: #dcecff;
        background: rgba(60, 112, 176, 0.45);
        border: 1px solid rgba(255, 255, 255, 0.18);
      }
      .zc-contact-main { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; }
      .zc-contact-name { font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .zc-contact-meta { font-size: 11.5px; color: var(--zc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .zc-contact-badge {
        flex: 0 0 auto; font-size: 11px; font-weight: 600; color: #d8e9ff;
        background: rgba(11, 102, 216, 0.26); border: 1px solid rgba(130, 189, 255, 0.28);
        border-radius: 8px; padding: 2px 6px; min-width: 24px; text-align: center;
      }

      .zc-detail { min-height: 0; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 14px; }
      .zc-detail-empty { margin: auto; max-width: 380px; align-items: flex-start; border-style: solid; }
      .zc-detail-content { display: flex; flex-direction: column; gap: 14px; min-height: 0; }
      .zc-contact-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
      .zc-contact-head h3 { margin: 0; font-size: 17px; font-weight: 650; line-height: 1.3; }
      .zc-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; color: var(--zc-faint); }
      .zc-contact-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; align-items: end; }
      .zc-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .zc-field-wide { grid-column: 1 / -1; }
      .zc-contact-form .zc-btn { justify-self: start; grid-column: 1 / -1; }

      .zc-notes { display: flex; flex-direction: column; gap: 10px; min-height: 0; }
      .zc-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
      .zc-section-head h4 { margin: 0; font-size: 14px; font-weight: 650; }
      .zc-count { color: var(--zc-faint); font-size: 12px; }
      .zc-note-form-row { display: grid; grid-template-columns: minmax(120px, 160px) minmax(140px, 180px) max-content; gap: 8px; align-items: end; }
      .zc-note-form-row .zc-btn { min-height: 36px; justify-self: start; }
      .zc-notes-list { display: flex; flex-direction: column; gap: 8px; }
      .zc-note {
        padding: 10px 12px; border-radius: var(--zc-radius-inner);
        background: var(--zc-panel-raised);
        border: 1px solid var(--zc-border);
        display: flex; flex-direction: column; gap: 8px;
      }
      .zc-note[data-status="doing"] { border-color: rgba(130, 189, 255, 0.3); }
      .zc-note[data-status="done"] { border-color: rgba(140, 227, 176, 0.26); }
      .zc-note-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13.5px; line-height: 1.5; }
      .zc-note-text.is-done { color: var(--zc-muted); text-decoration: line-through; }
      .zc-note-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      #za-crm-dialog .zc-note-meta select { width: auto; min-height: 30px; padding: 4px 8px; font-size: 12.5px; }
      .zc-note-due { font-size: 12px; color: var(--zc-muted); }
      .zc-note-due.is-overdue { color: var(--zc-warn); font-weight: 600; }
      .zc-note-actions { margin-inline-start: auto; display: flex; gap: 6px; }
      .zc-note-actions .zc-btn { min-height: 30px; padding: 0 10px; font-size: 12.5px; }
      .zc-note-edit { display: flex; flex-direction: column; gap: 8px; }
      .zc-note-edit-row { display: grid; grid-template-columns: minmax(120px, 160px) minmax(140px, 180px); gap: 8px; }
      .zc-note-edit-actions { display: flex; gap: 8px; justify-content: flex-end; }

      .zc-reports-panel { display: flex; flex-direction: column; gap: 12px; padding: 16px; overflow-y: auto; }
      .zc-reports-toolbar { display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap; }
      .zc-reports-toolbar .zc-field { flex: 1 1 220px; }
      .zc-hint { margin: 0; color: var(--zc-muted); font-size: 12.5px; }
      .zc-report-list { display: flex; flex-direction: column; gap: 10px; }
      .zc-report {
        padding: 14px; border-radius: var(--zc-radius-inner);
        background: var(--zc-panel-raised); border: 1px solid var(--zc-border);
        display: flex; flex-direction: column; gap: 8px;
      }
      .zc-report-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
      .zc-report-head h4 { margin: 0; font-size: 14px; font-weight: 650; }
      .zc-report-body {
        margin: 0; white-space: pre-wrap; overflow-wrap: anywhere;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12.5px; line-height: 1.55; color: #dce8f7;
        background: rgba(4, 9, 16, 0.5); border: 1px solid var(--zc-border);
        border-radius: 10px; padding: 10px 12px; max-height: 300px; overflow: auto;
      }

      .zc-footer {
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        padding: 10px 20px; border-top: 1px solid var(--zc-border);
        background: rgba(6, 11, 18, 0.45);
        color: var(--zc-muted); font-size: 12px;
      }
      .zc-footer .zc-mono { color: var(--zc-muted); }

      .zc-toast {
        position: absolute; inset-inline: 0; bottom: 54px; margin-inline: auto;
        z-index: 5; width: fit-content; max-width: min(520px, 88%);
        display: flex; align-items: center; gap: 10px;
        padding: 10px 14px; border-radius: 12px;
        color: var(--zc-text); font-size: 13px;
        background: rgba(12, 22, 35, 0.94);
        border: 1px solid var(--zc-border-strong);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48);
      }
      .zc-toast[hidden] { display: none !important; }
      .zc-toast-action {
        appearance: none; border: 1px solid rgba(130, 189, 255, 0.36);
        background: rgba(11, 102, 216, 0.25); color: #d8e9ff;
        font: inherit; font-size: 12.5px; font-weight: 600;
        min-height: 30px; padding: 0 10px; border-radius: 8px; cursor: pointer;
      }
      .zc-toast-action:hover { background: rgba(11, 102, 216, 0.4); }

      @media (prefers-reduced-motion: no-preference) {
        #za-crm-dialog[open] { animation: zc-lens-in 180ms var(--zc-ease); }
        @keyframes zc-lens-in {
          from { opacity: 0; transform: scale(0.975) translateY(6px); }
          to { opacity: 1; transform: none; }
        }
        .zc-btn, .zc-icon-btn, .zc-seg, .zc-contact { transition: background-color 150ms var(--zc-ease), border-color 150ms var(--zc-ease), color 150ms var(--zc-ease), transform 120ms var(--zc-ease); }
        .zc-btn:active:not(:disabled), .zc-icon-btn:active, .zc-seg:active, .zc-contact:active { transform: scale(0.985); }
        .zc-skeleton { animation: zc-pulse 900ms ease-out infinite alternate; }
        @keyframes zc-pulse { from { opacity: 0.55; } to { opacity: 1; } }
      }
      @media (prefers-reduced-motion: reduce) {
        #za-crm-dialog[open] { animation: none; }
      }
      @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
        #za-crm-dialog { background-color: rgba(11, 18, 29, 0.97); }
        #za-crm-fab { background: rgba(11, 18, 29, 0.97); }
      }
      @media (prefers-reduced-transparency: reduce) {
        #za-crm-dialog { background-color: rgba(11, 18, 29, 0.97); -webkit-backdrop-filter: none; backdrop-filter: none; }
        #za-crm-fab { background: rgba(11, 18, 29, 0.97); -webkit-backdrop-filter: none; backdrop-filter: none; }
      }
      @media (max-width: 760px) {
        #za-crm-dialog { width: calc(100vw - 16px); height: calc(100vh - 16px); max-height: calc(100vh - 16px); border-radius: 16px; }
        .zc-header { padding: 12px; gap: 10px; }
        .zc-head-actions { width: 100%; justify-content: space-between; }
        .zc-segmented { flex: 1 1 auto; justify-content: center; }
        .zc-seg { flex: 1 1 0; }
        .zc-crm-grid { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(140px, 38%) minmax(0, 1fr); }
        .zc-sidebar { border-right: 0; border-bottom: 1px solid var(--zc-border); padding: 10px; }
        .zc-detail { padding: 12px; }
        .zc-contact-form { grid-template-columns: minmax(0, 1fr); }
        .zc-note-form-row { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
        .zc-note-form-row .zc-btn { grid-column: 1 / -1; }
        .zc-reports-panel { padding: 12px; }
        .zc-footer { padding: 8px 12px; }
      }
      @media (max-width: 420px) {
        .zc-note-form-row, .zc-note-edit-row { grid-template-columns: minmax(0, 1fr); }
        .zc-brandmark { width: 34px; height: 34px; }
        .zc-title { font-size: 16px; }
      }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  function buildDialog() {
    if (dialog) return dialog;
    installStyle();
    dialog = document.createElement('dialog');
    dialog.id = 'za-crm-dialog';
    dialog.className = 'zc-dialog';
    dialog.setAttribute('aria-labelledby', 'za-crm-title');
    dialog.innerHTML = `
      <header class="zc-header">
        <div class="zc-heading">
          <span class="zc-brandmark" aria-hidden="true">${ICONS.note}</span>
          <div>
            <h2 class="zc-title" id="za-crm-title">Zalux CRM</h2>
            <p class="zc-sub" id="zc-statusline">Đang kết nối Agent</p>
          </div>
        </div>
        <div class="zc-head-actions">
          <div class="zc-segmented" role="tablist" aria-label="Khu vực CRM">
            <button type="button" class="zc-seg" id="zc-tab-crm" role="tab" aria-selected="true" aria-controls="zc-panel-crm">Liên hệ</button>
            <button type="button" class="zc-seg" id="zc-tab-reports" role="tab" aria-selected="false" aria-controls="zc-panel-reports" tabindex="-1">Báo cáo</button>
          </div>
          <button type="button" class="zc-icon-btn" id="za-crm-close" aria-label="Đóng CRM">${ICONS.close}</button>
        </div>
      </header>
      <div class="zc-body">
        <div class="zc-panel" id="zc-panel-crm" role="tabpanel" aria-labelledby="zc-tab-crm">
          <div class="zc-crm-grid">
            <aside class="zc-sidebar" aria-label="Danh sách liên hệ">
              <div class="zc-search-row">
                <div class="zc-input-wrap">
                  ${ICONS.search}
                  <label class="zc-sr-only" for="zc-search">Tìm liên hệ</label>
                  <input id="zc-search" type="search" placeholder="Tìm tên, số điện thoại, mã hội thoại" autocomplete="off">
                </div>
                <button type="button" class="zc-btn zc-btn-quiet" id="zc-add-contact-toggle" aria-expanded="false" aria-controls="zc-add-contact-form">Thêm</button>
              </div>
              <form id="zc-add-contact-form" class="zc-add-form" hidden novalidate>
                <label for="zc-new-conv">Mã hội thoại</label>
                <input id="zc-new-conv" name="convId" type="text" autocomplete="off" spellcheck="false" placeholder="Ví dụ: 123456789">
                <label for="zc-new-name">Tên ghi nhớ</label>
                <input id="zc-new-name" name="alias" type="text" autocomplete="off" placeholder="Ví dụ: An mua hàng">
                <div class="zc-form-actions">
                  <button type="button" class="zc-btn zc-btn-quiet" id="zc-use-current">Lấy hội thoại đang mở</button>
                  <button type="submit" class="zc-btn zc-btn-primary">Lưu liên hệ</button>
                </div>
                <p class="zc-error" id="zc-add-error" hidden></p>
              </form>
              <div class="zc-state" id="zc-contact-state" role="status" hidden></div>
              <div class="zc-skeleton-list" id="zc-contact-skeleton" hidden aria-hidden="true">
                <div class="zc-skeleton"></div><div class="zc-skeleton"></div><div class="zc-skeleton"></div>
              </div>
              <ul class="zc-contact-list" id="zc-contact-list" aria-label="Liên hệ"></ul>
            </aside>
            <section class="zc-detail" id="zc-detail" aria-label="Chi tiết liên hệ">
              <div class="zc-state zc-detail-empty" id="zc-detail-empty">
                <strong>Chọn một liên hệ</strong>
                <span>Xem thông tin, ghi chú tiến độ và trạng thái theo dõi của hội thoại.</span>
              </div>
              <div class="zc-detail-content" id="zc-detail-content" hidden>
                <div class="zc-contact-head">
                  <h3 id="zc-contact-name"></h3>
                  <span class="zc-mono" id="zc-contact-id"></span>
                </div>
                <form class="zc-contact-form" id="zc-contact-form" novalidate>
                  <div class="zc-field">
                    <label for="zc-alias">Tên ghi nhớ</label>
                    <input id="zc-alias" type="text" autocomplete="off" placeholder="Ví dụ: An mua hàng">
                  </div>
                  <div class="zc-field">
                    <label for="zc-phone">Số điện thoại</label>
                    <input id="zc-phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="09...">
                  </div>
                  <div class="zc-field zc-field-wide">
                    <label for="zc-tags">Thẻ (cách nhau dấu phẩy)</label>
                    <input id="zc-tags" type="text" autocomplete="off" placeholder="khách, ưu tiên">
                  </div>
                  <p class="zc-error" id="zc-contact-error" hidden></p>
                  <button type="submit" class="zc-btn zc-btn-primary">Lưu thông tin</button>
                </form>
                <section class="zc-notes" aria-labelledby="zc-notes-title">
                  <div class="zc-section-head">
                    <h4 id="zc-notes-title">Ghi chú tiến độ</h4>
                    <span class="zc-count" id="zc-notes-count"></span>
                  </div>
                  <form class="zc-note-form" id="zc-note-form" novalidate>
                    <label class="zc-sr-only" for="zc-note-content">Nội dung ghi chú</label>
                    <textarea id="zc-note-content" rows="2" placeholder="Ghi lại bước tiếp theo, nội dung cần theo dõi"></textarea>
                    <div class="zc-note-form-row">
                      <div class="zc-field">
                        <label for="zc-note-status">Trạng thái</label>
                        <select id="zc-note-status">
                          <option value="todo">Cần làm</option>
                          <option value="doing">Đang làm</option>
                          <option value="done">Hoàn tất</option>
                        </select>
                      </div>
                      <div class="zc-field">
                        <label for="zc-note-due">Hạn (tuỳ chọn)</label>
                        <input id="zc-note-due" type="date">
                      </div>
                      <button type="submit" class="zc-btn zc-btn-primary">Thêm ghi chú</button>
                    </div>
                    <p class="zc-error" id="zc-note-error" hidden></p>
                  </form>
                  <div class="zc-state" id="zc-notes-state" role="status" hidden></div>
                  <ul class="zc-notes-list" id="zc-notes-list" aria-label="Ghi chú"></ul>
                </section>
              </div>
            </section>
          </div>
        </div>
        <div class="zc-panel zc-reports-panel" id="zc-panel-reports" role="tabpanel" aria-labelledby="zc-tab-reports" hidden>
          <div class="zc-reports-toolbar">
            <div class="zc-field">
              <label for="zc-report-keyword">Từ khoá cần theo dõi (tuỳ chọn)</label>
              <input id="zc-report-keyword" type="text" autocomplete="off" placeholder="Ví dụ: báo giá, hợp đồng">
            </div>
            <button type="button" class="zc-btn zc-btn-primary" id="zc-generate-report">Tạo báo cáo</button>
          </div>
          <p class="zc-hint">Báo cáo được tổng hợp từ dữ liệu Agent đã lưu cục bộ. Không có dữ liệu nào được gửi ra ngoài.</p>
          <div class="zc-state" id="zc-reports-state" role="status" hidden></div>
          <div class="zc-report-list" id="zc-report-list"></div>
        </div>
      </div>
      <footer class="zc-footer">
        <span>Chế độ thụ động: chỉ đọc dữ liệu cục bộ, không tự gửi tin nhắn.</span>
        <span class="zc-mono" id="zc-stats"></span>
      </footer>
      <div class="zc-toast" id="zc-toast" role="status" aria-live="polite" hidden></div>
    `;
    (document.body || document.documentElement).appendChild(dialog);

    refs = {
      statusline: dialog.querySelector('#zc-statusline'),
      tabCrm: dialog.querySelector('#zc-tab-crm'),
      tabReports: dialog.querySelector('#zc-tab-reports'),
      panelCrm: dialog.querySelector('#zc-panel-crm'),
      panelReports: dialog.querySelector('#zc-panel-reports'),
      close: dialog.querySelector('#za-crm-close'),
      search: dialog.querySelector('#zc-search'),
      addToggle: dialog.querySelector('#zc-add-contact-toggle'),
      addForm: dialog.querySelector('#zc-add-contact-form'),
      addConv: dialog.querySelector('#zc-new-conv'),
      addName: dialog.querySelector('#zc-new-name'),
      addError: dialog.querySelector('#zc-add-error'),
      useCurrent: dialog.querySelector('#zc-use-current'),
      contactState: dialog.querySelector('#zc-contact-state'),
      contactSkeleton: dialog.querySelector('#zc-contact-skeleton'),
      contactList: dialog.querySelector('#zc-contact-list'),
      detailEmpty: dialog.querySelector('#zc-detail-empty'),
      detailContent: dialog.querySelector('#zc-detail-content'),
      contactName: dialog.querySelector('#zc-contact-name'),
      contactId: dialog.querySelector('#zc-contact-id'),
      contactForm: dialog.querySelector('#zc-contact-form'),
      alias: dialog.querySelector('#zc-alias'),
      phone: dialog.querySelector('#zc-phone'),
      tags: dialog.querySelector('#zc-tags'),
      contactError: dialog.querySelector('#zc-contact-error'),
      noteForm: dialog.querySelector('#zc-note-form'),
      noteContent: dialog.querySelector('#zc-note-content'),
      noteStatus: dialog.querySelector('#zc-note-status'),
      noteDue: dialog.querySelector('#zc-note-due'),
      noteError: dialog.querySelector('#zc-note-error'),
      notesState: dialog.querySelector('#zc-notes-state'),
      notesList: dialog.querySelector('#zc-notes-list'),
      notesCount: dialog.querySelector('#zc-notes-count'),
      reportKeyword: dialog.querySelector('#zc-report-keyword'),
      generateReport: dialog.querySelector('#zc-generate-report'),
      reportsState: dialog.querySelector('#zc-reports-state'),
      reportList: dialog.querySelector('#zc-report-list'),
      stats: dialog.querySelector('#zc-stats'),
      toast: dialog.querySelector('#zc-toast'),
    };

    refs.close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', onDialogClosed);
    refs.tabCrm.addEventListener('click', () => setView('crm'));
    refs.tabReports.addEventListener('click', () => setView('reports'));
    const tablist = refs.tabCrm.parentElement;
    tablist.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const next = state.view === 'crm' ? 'reports' : 'crm';
      setView(next);
      (next === 'crm' ? refs.tabCrm : refs.tabReports).focus();
    });
    refs.search.addEventListener('input', () => {
      state.query = refs.search.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { loadContacts({ quiet: true }); }, 220);
    });
    refs.addToggle.addEventListener('click', () => {
      setAddFormOpen(!state.addContactOpen);
    });
    refs.useCurrent.addEventListener('click', () => {
      const convId = detectCurrentConversation();
      if (convId) {
        refs.addConv.value = convId;
        showToast('Đã lấy mã hội thoại đang mở');
        setFormError(refs.addError, '');
      } else {
        setFormError(refs.addError, 'Không đọc được hội thoại đang mở. Nhập mã hội thoại thủ công.');
      }
    });
    refs.addForm.addEventListener('submit', onAddContactSubmit);
    refs.contactForm.addEventListener('submit', onContactSave);
    refs.noteForm.addEventListener('submit', onAddNoteSubmit);
    refs.generateReport.addEventListener('click', onGenerateReport);
    refs.reportKeyword.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        onGenerateReport();
      }
    });
    return dialog;
  }

  function setFormError(node, message) {
    if (!node) return;
    node.textContent = message || '';
    node.hidden = !message;
  }

  function setAddFormOpen(open) {
    state.addContactOpen = Boolean(open);
    if (!refs) return;
    refs.addForm.hidden = !state.addContactOpen;
    refs.addToggle.setAttribute('aria-expanded', state.addContactOpen ? 'true' : 'false');
    if (state.addContactOpen) {
      refs.addConv.focus();
    } else {
      setFormError(refs.addError, '');
    }
  }

  function setButtonBusy(button, busy) {
    if (!button) return;
    button.disabled = Boolean(busy);
    button.classList.toggle('is-busy', Boolean(busy));
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  function showToast(message, options = {}) {
    if (!refs) return;
    const toast = refs.toast;
    clearTimeout(toastTimer);
    toast.replaceChildren();
    toast.appendChild(el('span', 'zc-toast-text', message));
    if (options.actionLabel && typeof options.onAction === 'function') {
      const action = el('button', 'zc-toast-action', options.actionLabel);
      action.type = 'button';
      action.addEventListener('click', () => {
        toast.hidden = true;
        options.onAction();
      });
      toast.appendChild(action);
    }
    toast.hidden = false;
    const ms = options.duration || (options.actionLabel ? 8000 : 4000);
    toastTimer = setTimeout(() => {
      if (refs && refs.toast) refs.toast.hidden = true;
    }, ms);
  }

  function renderState(node, config) {
    if (!node) return;
    node.replaceChildren();
    node.hidden = false;
    if (config.title) node.appendChild(el('strong', '', config.title));
    if (config.message) node.appendChild(el('span', '', config.message));
    if (config.actionLabel && typeof config.onAction === 'function') {
      const btn = el('button', 'zc-btn zc-btn-quiet', config.actionLabel);
      btn.type = 'button';
      btn.addEventListener('click', config.onAction);
      node.appendChild(btn);
    }
  }

  function hideState(node) {
    if (!node) return;
    node.hidden = true;
  }

  function detectCurrentConversation() {
    try {
      const url = String(location.hash || '') + ' ' + String(location.search || '') + ' ' + String(location.pathname || '');
      const params = new URLSearchParams(String(location.search || '').replace(/^\?/, '') + '&' + String(location.hash || '').replace(/^#\/?/, ''));
      for (const key of ['convId', 'conversationId', 'threadId', 'chatId', 'cid']) {
        const value = params.get(key);
        if (value) return value;
      }
      const match = url.match(/(?:conv|conversation|thread|chat)[=/:-]([A-Za-z0-9._-]{2,})/i);
      if (match) return match[1];
      const selectors = [
        '[data-conv-id][aria-selected="true"]',
        '[data-conversation-id][aria-selected="true"]',
        '[data-thread-id][aria-selected="true"]',
        '[data-id^="conv-"][class*="active"]',
        '[data-id^="conversation-"][class*="active"]',
        '[class*="conversation"][class*="active"]',
      ];
      for (const sel of selectors) {
        const node = document.querySelector(sel);
        if (!node) continue;
        for (const attr of ['data-conv-id', 'data-conversation-id', 'data-thread-id', 'data-id']) {
          const v = node.getAttribute(attr);
          if (v) return v.replace(/^conv[-_:]/i, '');
        }
      }
    } catch (_) {}
    return '';
  }

  function setView(view) {
    state.view = view === 'reports' ? 'reports' : 'crm';
    if (!refs) return;
    const isCrm = state.view === 'crm';
    refs.tabCrm.setAttribute('aria-selected', isCrm ? 'true' : 'false');
    refs.tabReports.setAttribute('aria-selected', isCrm ? 'false' : 'true');
    refs.tabCrm.tabIndex = isCrm ? 0 : -1;
    refs.tabReports.tabIndex = isCrm ? -1 : 0;
    refs.panelCrm.hidden = !isCrm;
    refs.panelReports.hidden = isCrm;
    if (!isCrm) loadReports();
  }

  async function loadStatus() {
    try {
      const status = await agent.getStatus();
      state.status = status;
      state.statusError = '';
    } catch (err) {
      state.statusError = err && err.message ? err.message : 'Không đọc được trạng thái Agent';
    }
    renderStatus();
  }

  function renderStatus() {
    if (!refs) return;
    if (state.statusError) {
      refs.statusline.textContent = state.statusError;
      return;
    }
    const status = state.status;
    if (!status) {
      refs.statusline.textContent = 'Đang kết nối Agent';
      return;
    }
    const listener = status.listener || {};
    const stats = status.stats || {};
    const runningText = listener.running ? 'Agent đang lắng nghe' : 'Agent chưa chạy';
    refs.statusline.textContent = `${runningText} · ${stats.conversationCount || 0} hội thoại · ${stats.messageCount || 0} tin nhắn`;
    const diag = listener.bridge && listener.bridge.diagnostics;
    if (diag) {
      refs.statusline.title = `Hook: fetch ${diag.fetchHooked ? 'bật' : 'tắt'}, XHR ${diag.xhrHooked ? 'bật' : 'tắt'}, DOM ${diag.domObserver ? 'bật' : 'tắt'} · đã trích xuất ${diag.extracted || 0}`;
    }
    const db = listener.db || {};
    const tables = Number(db.tables || 0);
    refs.stats.textContent = tables
      ? `Nguồn DB: ${tables} bảng · Ghi chú mở: ${stats.openNoteCount || 0}`
      : `Ghi chú mở: ${stats.openNoteCount || 0} · Báo cáo: ${stats.reportCount || 0}`;
  }

  async function loadContacts(options = {}) {
    if (!refs) return;
    const quiet = Boolean(options.quiet) && state.contacts.length > 0;
    state.contactsState = 'loading';
    if (!quiet) {
      renderContactList();
    }
    try {
      const contacts = await crm.listContacts({ query: state.query, limit: 300 });
      state.contacts = Array.isArray(contacts) ? contacts : [];
      state.contactsState = 'ready';
      state.contactsError = '';
      if (state.selectedConvId) {
        const found = state.contacts.find((c) => c.convId === state.selectedConvId);
        if (found) {
          state.selected = found;
          populateContactForm(found);
        }
      }
    } catch (err) {
      state.contactsState = 'error';
      state.contactsError = err && err.message ? err.message : 'Không tải được danh sách liên hệ';
    }
    renderContactList();
    if (state.status) {
      loadStatus();
    }
  }

  function renderContactList() {
    if (!refs) return;
    const list = refs.contactList;
    const skeleton = refs.contactSkeleton;
    const stateNode = refs.contactState;
    list.replaceChildren();
    hideState(stateNode);
    skeleton.hidden = true;

    if (state.contactsState === 'loading' && !state.contacts.length) {
      skeleton.hidden = false;
      renderState(stateNode, { message: 'Đang tải liên hệ' });
      return;
    }
    if (state.contactsState === 'error') {
      renderState(stateNode, {
        title: 'Không tải được liên hệ',
        message: state.contactsError,
        actionLabel: 'Thử lại',
        onAction: () => loadContacts(),
      });
      return;
    }
    if (!state.contacts.length) {
      const emptyMessage = state.query
        ? 'Không có liên hệ nào khớp từ khoá tìm kiếm.'
        : 'Chưa có liên hệ nào. Liên hệ sẽ tự xuất hiện khi Agent nhận được tin nhắn, hoặc thêm thủ công.';
      renderState(stateNode, {
        title: state.query ? 'Không có kết quả' : 'Chưa có liên hệ',
        message: emptyMessage,
        actionLabel: state.query ? '' : 'Thêm liên hệ',
        onAction: state.query ? null : () => setAddFormOpen(true),
      });
      return;
    }

    for (const contact of state.contacts) {
      const item = el('li', 'zc-contact-item');
      const btn = el('button', 'zc-contact');
      btn.type = 'button';
      btn.classList.toggle('is-selected', contact.convId === state.selectedConvId);
      if (contact.convId === state.selectedConvId) btn.setAttribute('aria-current', 'true');
      const avatar = el('span', 'zc-avatar', initials(contact.name));
      avatar.setAttribute('aria-hidden', 'true');
      const main = el('span', 'zc-contact-main');
      main.appendChild(el('span', 'zc-contact-name', contact.name || contact.convId));
      const metaParts = [];
      if (contact.tags && contact.tags.length) metaParts.push(contact.tags.join(', '));
      if (contact.phone) metaParts.push(contact.phone);
      if (contact.lastMessageAt) metaParts.push(fmtDate(contact.lastMessageAt));
      main.appendChild(el('span', 'zc-contact-meta', metaParts.join(' · ') || contact.convId));
      btn.appendChild(avatar);
      btn.appendChild(main);
      if (contact.openNoteCount > 0) {
        const badge = el('span', 'zc-contact-badge', String(contact.openNoteCount));
        badge.setAttribute('aria-label', `${contact.openNoteCount} ghi chú đang mở`);
        btn.appendChild(badge);
      }
      btn.addEventListener('click', () => selectContact(contact.convId));
      item.appendChild(btn);
      list.appendChild(item);
    }
  }

  async function selectContact(convId) {
    if (!convId) return;
    state.selectedConvId = convId;
    state.selected = state.contacts.find((c) => c.convId === convId) || null;
    state.editingNoteId = null;
    state.editDraft = null;
    state.notes = [];
    state.notesState = 'loading';
    state.notesError = '';
    renderContactList();
    renderDetail();
    renderNotes();
    await loadNotes(convId);
  }

  function populateContactForm(contact) {
    if (!contact || !refs) return;
    refs.alias.value = contact.alias || '';
    refs.phone.value = contact.phone || '';
    refs.tags.value = Array.isArray(contact.tags) ? contact.tags.join(', ') : '';
    setFormError(refs.contactError, '');
  }

  function renderDetail() {
    if (!refs) return;
    const hasSelection = Boolean(state.selectedConvId && state.selected);
    refs.detailEmpty.hidden = hasSelection;
    refs.detailContent.hidden = !hasSelection;
    if (!hasSelection) return;
    const contact = state.selected;
    refs.contactName.textContent = contact.name || contact.convId;
    refs.contactId.textContent = contact.convId;
    populateContactForm(contact);
  }

  async function loadNotes(convId) {
    const target = convId || state.selectedConvId;
    if (!target) return;
    state.notesState = 'loading';
    state.notesError = '';
    renderNotes();
    try {
      const notes = await crm.listNotes({ convId: target, limit: 300 });
      if (state.selectedConvId !== target) return;
      state.notes = Array.isArray(notes) ? notes : [];
      state.notesState = 'ready';
    } catch (err) {
      if (state.selectedConvId !== target) return;
      state.notesState = 'error';
      state.notesError = err && err.message ? err.message : 'Không tải được ghi chú';
    }
    renderNotes();
  }

  function renderNotes() {
    if (!refs) return;
    const list = refs.notesList;
    const stateNode = refs.notesState;
    list.replaceChildren();
    hideState(stateNode);
    refs.notesCount.textContent = state.notes.length ? `${state.notes.length} ghi chú` : '';

    if (state.notesState === 'loading') {
      renderState(stateNode, { message: 'Đang tải ghi chú' });
      return;
    }
    if (state.notesState === 'error') {
      renderState(stateNode, {
        title: 'Không tải được ghi chú',
        message: state.notesError,
        actionLabel: 'Thử lại',
        onAction: () => loadNotes(),
      });
      return;
    }
    if (!state.notes.length) {
      renderState(stateNode, {
        title: 'Chưa có ghi chú',
        message: 'Thêm ghi chú để theo dõi tiến độ chăm sóc liên hệ này.',
      });
      return;
    }

    for (const note of state.notes) {
      const item = el('li', 'zc-note');
      item.dataset.status = note.status;
      if (state.editingNoteId === note.id) {
        item.appendChild(buildNoteEditForm(note));
      } else {
        item.appendChild(buildNoteView(note));
      }
      list.appendChild(item);
    }
  }

  function buildNoteView(note) {
    const wrap = document.createDocumentFragment();
    const text = el('p', 'zc-note-text', note.content);
    if (note.status === 'done') text.classList.add('is-done');
    wrap.appendChild(text);

    const meta = el('div', 'zc-note-meta');
    const statusSelect = document.createElement('select');
    statusSelect.setAttribute('aria-label', 'Trạng thái ghi chú');
    for (const status of Object.keys(STATUS_LABELS)) {
      const opt = document.createElement('option');
      opt.value = status;
      opt.textContent = STATUS_LABELS[status];
      if (status === note.status) opt.selected = true;
      statusSelect.appendChild(opt);
    }
    statusSelect.addEventListener('change', async () => {
      const next = statusSelect.value;
      statusSelect.disabled = true;
      try {
        const updated = await crm.updateNote(note.id, { status: next });
        Object.assign(note, updated);
        renderNotes();
        showToast('Đã cập nhật trạng thái ghi chú');
      } catch (err) {
        statusSelect.value = note.status;
        statusSelect.disabled = false;
        showToast(err && err.message ? err.message : 'Không cập nhật được trạng thái');
      }
    });
    meta.appendChild(statusSelect);

    if (note.dueAt) {
      const overdue = note.status !== 'done' && note.dueAt < Date.now();
      const due = el('span', `zc-note-due${overdue ? ' is-overdue' : ''}`, `${overdue ? 'Quá hạn' : 'Hạn'} ${fmtDateTime(note.dueAt)}`);
      meta.appendChild(due);
    }

    const actions = el('div', 'zc-note-actions');
    const editBtn = el('button', 'zc-btn zc-btn-quiet', 'Sửa');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => {
      state.editingNoteId = note.id;
      state.editDraft = {
        content: note.content,
        status: note.status,
        due: tsToDateInput(note.dueAt),
      };
      renderNotes();
      const editArea = refs.notesList.querySelector('.zc-note-edit textarea');
      if (editArea) editArea.focus();
    });
    const deleteBtn = el('button', 'zc-btn zc-btn-danger', 'Xoá');
    deleteBtn.type = 'button';
    deleteBtn.addEventListener('click', () => onDeleteNote(note));
    actions.appendChild(editBtn);
    actions.appendChild(deleteBtn);
    meta.appendChild(actions);
    wrap.appendChild(meta);
    return wrap;
  }

  function buildNoteEditForm(note) {
    const form = el('form', 'zc-note-edit');
    form.noValidate = true;
    const area = document.createElement('textarea');
    area.rows = 3;
    area.value = state.editDraft ? state.editDraft.content : note.content;
    area.setAttribute('aria-label', 'Nội dung ghi chú');
    form.appendChild(area);

    const row = el('div', 'zc-note-edit-row');
    const statusField = el('div', 'zc-field');
    const statusLabel = el('label', '', 'Trạng thái');
    const statusId = `zc-edit-status-${note.id}`;
    statusLabel.setAttribute('for', statusId);
    const statusSelect = document.createElement('select');
    statusSelect.id = statusId;
    for (const status of Object.keys(STATUS_LABELS)) {
      const opt = document.createElement('option');
      opt.value = status;
      opt.textContent = STATUS_LABELS[status];
      if (status === (state.editDraft ? state.editDraft.status : note.status)) opt.selected = true;
      statusSelect.appendChild(opt);
    }
    statusField.appendChild(statusLabel);
    statusField.appendChild(statusSelect);

    const dueField = el('div', 'zc-field');
    const dueLabel = el('label', '', 'Hạn (tuỳ chọn)');
    const dueId = `zc-edit-due-${note.id}`;
    dueLabel.setAttribute('for', dueId);
    const dueInput = document.createElement('input');
    dueInput.id = dueId;
    dueInput.type = 'date';
    dueInput.value = state.editDraft ? state.editDraft.due : tsToDateInput(note.dueAt);
    dueField.appendChild(dueLabel);
    dueField.appendChild(dueInput);
    row.appendChild(statusField);
    row.appendChild(dueField);
    form.appendChild(row);

    const error = el('p', 'zc-error', '');
    error.hidden = true;
    form.appendChild(error);

    const actions = el('div', 'zc-note-edit-actions');
    const cancel = el('button', 'zc-btn zc-btn-quiet', 'Huỷ');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      state.editingNoteId = null;
      state.editDraft = null;
      renderNotes();
    });
    const save = el('button', 'zc-btn zc-btn-primary', 'Lưu ghi chú');
    save.type = 'submit';
    actions.appendChild(cancel);
    actions.appendChild(save);
    form.appendChild(actions);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const content = area.value.trim();
      if (!content) {
        error.textContent = 'Nội dung ghi chú không được để trống.';
        error.hidden = false;
        area.focus();
        return;
      }
      setButtonBusy(save, true);
      try {
        const updated = await crm.updateNote(note.id, {
          content,
          status: statusSelect.value,
          dueAt: dateInputToTs(dueInput.value),
        });
        Object.assign(note, updated);
        state.editingNoteId = null;
        state.editDraft = null;
        renderNotes();
        showToast('Đã cập nhật ghi chú');
      } catch (err) {
        setButtonBusy(save, false);
        error.textContent = err && err.message ? err.message : 'Không lưu được ghi chú';
        error.hidden = false;
      }
    });
    return form;
  }

  async function onDeleteNote(note) {
    try {
      await crm.deleteNote(note.id);
      state.notes = state.notes.filter((n) => n.id !== note.id);
      if (state.selected) {
        state.selected.openNoteCount = Math.max(0, Number(state.selected.openNoteCount || 0) - 1);
        state.selected.noteCount = Math.max(0, Number(state.selected.noteCount || 0) - 1);
      }
      renderNotes();
      renderContactList();
      showToast('Đã xoá ghi chú', {
        actionLabel: 'Hoàn tác',
        onAction: async () => {
          try {
            await crm.restoreNote(note.id);
            await loadNotes();
            showToast('Đã khôi phục ghi chú');
          } catch (err) {
            showToast(err && err.message ? err.message : 'Không khôi phục được ghi chú');
          }
        },
      });
    } catch (err) {
      showToast(err && err.message ? err.message : 'Không xoá được ghi chú');
    }
  }

  async function onAddNoteSubmit(e) {
    e.preventDefault();
    if (!state.selectedConvId || state.notesBusy) return;
    const content = refs.noteContent.value.trim();
    if (!content) {
      setFormError(refs.noteError, 'Nội dung ghi chú không được để trống.');
      refs.noteContent.focus();
      return;
    }
    setFormError(refs.noteError, '');
    state.notesBusy = true;
    const submitBtn = refs.noteForm.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true);
    try {
      const note = await crm.addNote({
        convId: state.selectedConvId,
        content,
        status: refs.noteStatus.value,
        dueAt: dateInputToTs(refs.noteDue.value),
      });
      state.notes.unshift(note);
      state.notesState = 'ready';
      refs.noteContent.value = '';
      refs.noteDue.value = '';
      refs.noteStatus.value = 'todo';
      if (note.status !== 'done' && state.selected) {
        state.selected.openNoteCount = Number(state.selected.openNoteCount || 0) + 1;
        state.selected.noteCount = Number(state.selected.noteCount || 0) + 1;
      }
      renderNotes();
      renderContactList();
      showToast('Đã thêm ghi chú');
    } catch (err) {
      setFormError(refs.noteError, err && err.message ? err.message : 'Không thêm được ghi chú');
    } finally {
      state.notesBusy = false;
      setButtonBusy(submitBtn, false);
    }
  }

  async function onContactSave(e) {
    e.preventDefault();
    if (!state.selected || state.contactBusy) return;
    state.contactBusy = true;
    const submitBtn = refs.contactForm.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true);
    setFormError(refs.contactError, '');
    try {
      const saved = await crm.upsertContact({
        convId: state.selected.convId,
        displayName: state.selected.displayName || '',
        alias: refs.alias.value,
        phone: refs.phone.value,
        tags: refs.tags.value,
      });
      state.selected.alias = saved.alias;
      state.selected.phone = saved.phone;
      state.selected.tags = saved.tags;
      state.selected.name = saved.alias || state.selected.conversationTitle || state.selected.displayName || state.selected.convId;
      state.selected.hasContact = true;
      renderDetail();
      showToast('Đã lưu thông tin liên hệ');
      await loadContacts({ quiet: true });
    } catch (err) {
      setFormError(refs.contactError, err && err.message ? err.message : 'Không lưu được thông tin liên hệ');
    } finally {
      state.contactBusy = false;
      setButtonBusy(submitBtn, false);
    }
  }

  async function onAddContactSubmit(e) {
    e.preventDefault();
    const convId = refs.addConv.value.trim();
    if (!convId) {
      setFormError(refs.addError, 'Nhập mã hội thoại để tạo liên hệ.');
      refs.addConv.focus();
      return;
    }
    setFormError(refs.addError, '');
    const submitBtn = refs.addForm.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true);
    try {
      const saved = await crm.upsertContact({
        convId,
        alias: refs.addName.value,
      });
      setAddFormOpen(false);
      refs.addForm.reset();
      await loadContacts({ quiet: false });
      const exists = state.contacts.find((c) => c.convId === saved.convId);
      if (!exists) {
        state.contacts.unshift({
          convId: saved.convId,
          name: saved.alias || saved.convId,
          displayName: saved.displayName || '',
          alias: saved.alias || '',
          phone: saved.phone || '',
          tags: saved.tags || [],
          conversationTitle: '',
          lastMessageAt: null,
          noteCount: 0,
          openNoteCount: 0,
          hasContact: true,
        });
        renderContactList();
      }
      await selectContact(saved.convId);
      showToast('Đã lưu liên hệ');
    } catch (err) {
      setFormError(refs.addError, err && err.message ? err.message : 'Không lưu được liên hệ');
    } finally {
      setButtonBusy(submitBtn, false);
    }
  }

  async function loadReports() {
    if (!refs) return;
    if (!state.reports.length) {
      state.reportsState = 'loading';
      renderReports();
    }
    try {
      const reports = await agent.listReports({ limit: 30 });
      state.reports = Array.isArray(reports) ? reports : [];
      state.reportsState = 'ready';
      state.reportsError = '';
    } catch (err) {
      state.reportsState = 'error';
      state.reportsError = err && err.message ? err.message : 'Không tải được báo cáo';
    }
    renderReports();
  }

  function renderReports() {
    if (!refs) return;
    refs.reportList.replaceChildren();
    hideState(refs.reportsState);
    if (state.reportsState === 'loading') {
      renderState(refs.reportsState, { message: 'Đang tải báo cáo' });
      return;
    }
    if (state.reportsState === 'error') {
      renderState(refs.reportsState, {
        title: 'Không tải được báo cáo',
        message: state.reportsError,
        actionLabel: 'Thử lại',
        onAction: () => loadReports(),
      });
      return;
    }
    if (!state.reports.length) {
      renderState(refs.reportsState, {
        title: 'Chưa có báo cáo',
        message: 'Tạo báo cáo để xem tổng quan hội thoại, ghi chú đến hạn và từ khoá cần theo dõi.',
      });
      return;
    }
    for (const report of state.reports) {
      const article = el('article', 'zc-report');
      const head = el('div', 'zc-report-head');
      head.appendChild(el('h4', '', report.title || 'Báo cáo'));
      head.appendChild(el('span', 'zc-mono', fmtDateTime(report.createdAt)));
      article.appendChild(head);
      const body = el('pre', 'zc-report-body', report.body || '');
      article.appendChild(body);
      refs.reportList.appendChild(article);
    }
  }

  async function onGenerateReport() {
    if (state.reportGenerating) return;
    state.reportGenerating = true;
    const btn = refs.generateReport;
    setButtonBusy(btn, true);
    renderState(refs.reportsState, { message: 'Đang tạo báo cáo' });
    try {
      const keyword = refs.reportKeyword.value.trim();
      const report = await agent.generateReport({ type: 'manual', keyword });
      state.reports.unshift(report);
      state.reportsState = 'ready';
      state.reportsError = '';
      renderReports();
      showToast('Đã tạo báo cáo');
      loadStatus();
    } catch (err) {
      const message = err && err.message ? err.message : 'Không tạo được báo cáo';
      if (state.reports.length) {
        state.reportsState = 'ready';
        renderReports();
        showToast(message);
      } else {
        state.reportsState = 'error';
        state.reportsError = message;
        renderReports();
      }
    } finally {
      state.reportGenerating = false;
      setButtonBusy(btn, false);
    }
  }

  async function openDialog() {
    lastTrigger = document.activeElement;
    buildDialog();
    state.currentConv = detectCurrentConversation();
    if (!dialog.open) dialog.showModal();
    state.open = true;
    if (tabEl) tabEl.classList.add('selected');
    if (fabEl) fabEl.classList.remove('selected');

    state.statusError = '';
    renderStatus();
    setView(state.view);
    refs.search.value = state.query;
    await Promise.all([loadStatus(), loadContacts(), loadReports()]);

    if (state.currentConv) {
      const match = state.contacts.find((c) => c.convId === state.currentConv);
      if (match) await selectContact(match.convId);
    }

    fontFocusSafe(refs.search);
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = setInterval(() => {
      if (state.open) loadStatus();
    }, 5000);
  }

  function fontFocusSafe(node) {
    if (node && typeof node.focus === 'function') {
      try { node.focus({ preventScroll: true }); } catch (_) { try { node.focus(); } catch (_) {} }
    }
  }

  function onDialogClosed() {
    state.open = false;
    if (tabEl) tabEl.classList.remove('selected');
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
    if (lastTrigger && typeof lastTrigger.focus === 'function' && document.contains(lastTrigger)) {
      try { lastTrigger.focus(); } catch (_) {}
    } else if (tabEl) {
      try { tabEl.focus(); } catch (_) {}
    }
  }

  function installFab() {
    if (fabEl) return;
    fabEl = document.createElement('button');
    fabEl.id = 'za-crm-fab';
    fabEl.type = 'button';
    fabEl.textContent = 'CRM';
    fabEl.setAttribute('aria-label', 'Mở Zalux CRM');
    fabEl.hidden = true;
    fabEl.addEventListener('click', openDialog);
    (document.body || document.documentElement).appendChild(fabEl);
  }

  function installTab() {
    if (document.getElementById('za-crm-tab')) {
      tabEl = document.getElementById('za-crm-tab');
      if (fabEl) fabEl.hidden = true;
      return true;
    }
    const bottom = document.querySelector('#main-tab .nav__tabs__bottom');
    if (!bottom) {
      installFab();
      if (fabEl) fabEl.hidden = false;
      return false;
    }
    tabEl = document.createElement('button');
    tabEl.id = 'za-crm-tab';
    tabEl.type = 'button';
    tabEl.className = 'clickable leftbar-tab flx flx-col flx-al-c flx-center rel';
    tabEl.title = 'Zalux CRM';
    tabEl.setAttribute('aria-label', 'Mở Zalux CRM');
    tabEl.innerHTML = `<div class="mmi-icon-wr"><div class="z-noti-badge-container">${ICONS.tab}</div></div><div class="lb-tab-title truncate">CRM</div>`;
    tabEl.addEventListener('click', openDialog);
    bottom.insertBefore(tabEl, bottom.firstChild);
    if (fabEl) fabEl.hidden = true;
    return true;
  }

  function onGlobalKeydown(e) {
    if (e.ctrlKey && e.shiftKey && String(e.key || '').toLowerCase() === 'm') {
      e.preventDefault();
      if (state.open && dialog && dialog.open) dialog.close();
      else openDialog();
    }
  }

  installStyle();
  installTab();
  window.addEventListener('zalux:open-crm', openDialog);
  window.addEventListener('keydown', onGlobalKeydown);
  if (installTimer) clearInterval(installTimer);
  installTimer = setInterval(() => {
    if (!document.getElementById('za-crm-tab')) installTab();
    if (!document.getElementById('za-crm-dialog') && !document.getElementById('za-crm-fab') && !document.querySelector('#main-tab .nav__tabs__bottom')) {
      installFab();
      if (fabEl) fabEl.hidden = false;
    }
  }, 1500);
})();
