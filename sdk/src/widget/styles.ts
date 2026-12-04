/**
 * Styles inside the widget's shadow root: the page's CSS can't reach in and these can't leak out. Applied as a
 * constructed stylesheet where supported, so a strict `style-src` CSP on the page doesn't block them.
 */
export const CSS = `
:host { all: initial; --ais-primary: #2f5bea; --ais-bg: #ffffff; --ais-fg: #17181c; --ais-muted: #5d606b; --ais-border: #dcdde3; --ais-soft: #f4f5f8;
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ais-fg); }
:host([data-theme="dark"]) { --ais-bg: #1a1c20; --ais-fg: #ececef; --ais-muted: #a0a3ad; --ais-border: #2e3138; --ais-soft: #24272c; }
@media (prefers-color-scheme: dark) { :host([data-theme="auto"]) { --ais-bg: #1a1c20; --ais-fg: #ececef; --ais-muted: #a0a3ad; --ais-border: #2e3138; --ais-soft: #24272c; } }
* { box-sizing: border-box; }
button, input { font: inherit; color: inherit; }
button { cursor: pointer; }
:focus-visible { outline: 2px solid var(--ais-primary); outline-offset: 2px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.launcher { position: fixed; bottom: 20px; right: 20px; z-index: 2147483000; display: flex; align-items: center; gap: 8px; border: 0;
  border-radius: 999px; padding: 12px 18px; background: var(--ais-primary); color: #fff; box-shadow: 0 6px 20px rgba(0,0,0,.2); }
:host([data-position="bottom-left"]) .launcher { right: auto; left: 20px; }
.launcher svg { width: 20px; height: 20px; fill: currentColor; }
.panel { display: flex; flex-direction: column; background: var(--ais-bg); color: var(--ais-fg); border: 1px solid var(--ais-border);
  border-radius: 14px; overflow: hidden; }
.floating { position: fixed; bottom: 84px; right: 20px; z-index: 2147483000; width: min(400px, calc(100vw - 40px));
  height: min(600px, calc(100vh - 110px)); box-shadow: 0 12px 40px rgba(0,0,0,.25); }
:host([data-position="bottom-left"]) .floating { right: auto; left: 20px; }
.inline { width: 100%; min-height: 320px; max-height: 640px; }
[hidden] { display: none !important; }
header { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--ais-border); }
header img { width: 28px; height: 28px; object-fit: contain; }
header h2 { flex: 1; margin: 0; font-size: 16px; font-weight: 600; }
.close { border: 0; background: transparent; font-size: 22px; line-height: 1; padding: 2px 6px; border-radius: 6px; }
.new { border: 1px solid var(--ais-border); background: var(--ais-bg); border-radius: 8px; padding: 3px 9px; font-size: 13px; }
.note { margin: 0 0 6px; color: var(--ais-muted); font-size: 13px; }
.log { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 12px; }
.welcome { margin: 0; color: var(--ais-muted); }
.suggestions { display: flex; flex-wrap: wrap; gap: 6px; }
.suggestions button { border: 1px solid var(--ais-border); background: var(--ais-soft); border-radius: 999px; padding: 5px 12px; font-size: 14px; text-align: left; }
.msg { max-width: 100%; }
.user { align-self: flex-end; background: var(--ais-primary); color: #fff; border-radius: 14px 14px 4px 14px; padding: 8px 12px; overflow-wrap: anywhere; }
.bot { background: var(--ais-soft); border-radius: 14px 14px 14px 4px; padding: 10px 12px; }
.status { margin: 0; color: var(--ais-muted); font-size: 14px; }
.answer { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.answer a { color: var(--ais-primary); text-decoration: none; font-size: 12px; vertical-align: super; margin: 0 1px; }
.error { margin: 0; color: #b42318; }
.sources { margin: 10px 0 0; padding: 8px 0 0; border-top: 1px solid var(--ais-border); font-size: 13px; }
.sources h3 { margin: 0 0 4px; font-size: 13px; color: var(--ais-muted); font-weight: 600; }
.sources ol { margin: 0; padding-left: 20px; display: grid; gap: 6px; }
.sources a { color: var(--ais-primary); overflow-wrap: anywhere; }
.sources p { margin: 2px 0 0; color: var(--ais-muted); }
.actions { display: flex; gap: 6px; margin-top: 8px; align-items: center; font-size: 13px; color: var(--ais-muted); }
.actions button { border: 1px solid var(--ais-border); background: var(--ais-bg); border-radius: 8px; padding: 3px 9px; font-size: 13px; }
.actions button[aria-pressed="true"] { border-color: var(--ais-primary); color: var(--ais-primary); }
form { display: flex; gap: 8px; padding: 10px; border-top: 1px solid var(--ais-border); }
form input { flex: 1; min-width: 0; border: 1px solid var(--ais-border); border-radius: 10px; padding: 9px 12px; background: var(--ais-bg); }
.send { border: 0; border-radius: 10px; padding: 9px 16px; background: var(--ais-primary); color: #fff; font-weight: 600; }
.send:disabled { opacity: .6; cursor: default; }
.powered { margin: 0; padding: 0 12px 8px; font-size: 11px; color: var(--ais-muted); text-align: center; }
@media (max-width: 480px) {
  .floating { inset: 0; width: 100%; height: 100%; max-height: none; border-radius: 0; border: 0; }
}
`
