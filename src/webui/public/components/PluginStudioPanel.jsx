/**
 * Plugin Studio - build no-code plugins that the plugin-runtime module runs.
 *
 * The block forms are drawn from the catalog the bot sends (plugins:catalog), so a new
 * trigger or block type needs no change here. Plugins keep their text as Discord
 * markdown with {placeholders}; the editor shows placeholders as chips.
 */
var { useState, useEffect, useRef, useLayoutEffect } = React;

const PS_CONTENT_TYPE = 'application/x-plugin+json';
const PS_TOKEN_RE = /\{([a-zA-Z0-9_.:-]+)\}/g;
const PS_GROUP_COLORS = { Trigger: '#1abc9c', Messages: '#5865F2', Members: '#3ba55d', Data: '#f0a020', 'Saved lists': '#e67e22', Logic: '#eb459e', Panels: '#9b59b6', Other: '#888' };
const PS_BUTTON_STYLES = [
  { value: 'primary', label: 'Blue' },
  { value: 'secondary', label: 'Grey' },
  { value: 'success', label: 'Green' },
  { value: 'danger', label: 'Red' },
  { value: 'link', label: 'Link' },
];
const PS_OPTION_TYPES = [
  { value: 'string', label: 'Text', sample: 'some text' },
  { value: 'integer', label: 'Whole number', sample: '3' },
  { value: 'number', label: 'Number', sample: '2.5' },
  { value: 'boolean', label: 'Yes or no', sample: 'true' },
  { value: 'user', label: 'Member', sample: '@maya' },
  { value: 'channel', label: 'Channel', sample: '#general' },
  { value: 'role', label: 'Role', sample: '@Members' },
];
const PS_SCOPE_LABELS = { user: 'One per user', guild: 'One per server', global: 'One for the whole bot' };

const PS_CSS = `
.ps-root{--ps-bg:#202225;--ps-card:#2b2d31;--ps-line:#3f4147;--ps-muted:#949ba4;--ps-accent:#5865F2}
.ps-root *{box-sizing:border-box}
.ps-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.ps-head h2{margin:0;font-size:1.3rem;color:#fff}
.ps-sub{color:var(--ps-muted);font-size:.9rem}
.ps-section{background:#2a2a2a;border:1px solid #333;border-radius:8px;padding:16px;margin-bottom:14px}
.ps-section h3{margin:0 0 10px;font-size:1rem;color:#fff}
.ps-gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:10px}
.ps-tcard{display:block;background:var(--ps-card);border:1px solid var(--ps-line);border-radius:8px;padding:12px;cursor:pointer;text-align:left;color:inherit;font:inherit}
.ps-tcard:hover,.ps-tcard:focus-visible{border-color:var(--ps-accent);outline:none}
.ps-tcard strong{display:flex;align-items:center;gap:6px;color:#fff;margin-bottom:2px}
.ps-tcard span{color:var(--ps-muted);font-size:.85rem}
.ps-plist{display:grid;gap:8px}
.ps-pitem{display:flex;gap:12px;align-items:center;background:var(--ps-card);border:1px solid var(--ps-line);border-radius:8px;padding:10px 12px}
.ps-pitem .ps-grow{flex:1;min-width:0}
.ps-pitem strong{color:#fff}
.ps-badge{display:inline-flex;align-items:center;gap:4px;font-size:.75rem;padding:1px 7px;border-radius:10px;background:#3a3c42;color:#dbdee1;margin-right:4px;white-space:nowrap}
.ps-badge.test{background:#2d3a5c;color:#b9c4ff}
.ps-badge.global{background:#244a33;color:#9fe0b4}
.ps-badge.off{background:#4a2b2b;color:#f0b0b0}
.ps-badge.warnb{background:#4a3c18;color:#f3d38a}
.ps-warn{display:flex;gap:12px;background:#3a3018;border:1px solid #6b5520;border-radius:8px;padding:12px;margin-bottom:10px;color:#f3e2b3}
.ps-warn>.ps-ico{color:#f0b232;flex:none;margin-top:2px}
.ps-warn strong{color:#fff}
.ps-warn ol{margin:6px 0 0;padding-left:20px}
.ps-warn li{margin:6px 0}
.ps-warn code,.ps-code-inline{background:#1e1f22;padding:1px 5px;border-radius:4px;font-size:.85em}
.ps-warn pre{background:#1e1f22;border-radius:6px;padding:6px 8px;margin:4px 0 0;font-size:.8rem;overflow-x:auto}
.ps-ok{color:#7fd69a}
.ps-todo{color:#f0b232}
.ps-bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;background:#2a2a2a;border:1px solid #333;border-radius:8px;padding:8px 10px;margin-bottom:10px}
.ps-bar .ps-name{flex:1;min-width:160px;background:transparent!important;border:1px solid transparent!important;color:#fff!important;font-size:1.1rem!important;font-weight:600;padding:4px 6px}
.ps-bar .ps-name:hover,.ps-bar .ps-name:focus{border-color:var(--ps-line)!important}
.ps-seg{display:inline-flex;border:1px solid var(--ps-line);border-radius:6px;overflow:hidden}
.ps-seg button{background:transparent;border:0;color:#b5bac1;padding:5px 12px;cursor:pointer;font:inherit;font-size:.85rem}
.ps-seg button.on{background:var(--ps-accent);color:#fff}
.ps-switch{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:.85rem;color:#b5bac1}
.ps-switch input{accent-color:#3ba55d;width:16px;height:16px}
.ps-dirty{font-size:.8rem;color:#f0b232}
.ps-work{display:grid;grid-template-columns:210px minmax(0,1fr) 400px;gap:10px;align-items:start}
.ps-work.nopal{grid-template-columns:minmax(0,1fr) 400px}
.ps-work.noside{grid-template-columns:210px minmax(0,1fr)}
.ps-work.nopal.noside{grid-template-columns:minmax(0,1fr)}
@media(max-width:1250px){.ps-work,.ps-work.noside{grid-template-columns:190px minmax(0,1fr)}.ps-work.nopal,.ps-work.nopal.noside{grid-template-columns:minmax(0,1fr)}.ps-insp{grid-column:1/-1;position:static!important}}
@media(max-width:760px){.ps-work{grid-template-columns:minmax(0,1fr)}.ps-pal{position:static!important;max-height:none!important}}
.ps-pane{background:#2a2a2a;border:1px solid #333;border-radius:8px;padding:10px}
.ps-pal{position:sticky;top:8px;max-height:calc(100vh - 16px);overflow:auto}
.ps-pal input[type=search]{width:100%;margin-bottom:4px}
.ps-paltip{font-size:.75rem;color:var(--ps-muted);margin-bottom:6px}
.ps-palgroup{font-size:.72rem;color:var(--ps-muted);margin:10px 0 4px;font-weight:700}
.ps-palitem{display:flex;align-items:center;gap:8px;width:100%;background:var(--ps-card);border:1px solid var(--ps-line);border-left:3px solid var(--c);border-radius:6px;padding:6px 8px;margin-bottom:4px;color:#dbdee1;cursor:grab;font:inherit;font-size:.85rem;text-align:left}
.ps-palitem:hover{border-color:var(--c)}
.ps-palitem .ps-ico{color:var(--c);flex:none}
.ps-tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}
.ps-ttab{display:inline-flex;align-items:center;gap:6px;background:var(--ps-card);border:1px solid var(--ps-line);border-radius:16px;padding:4px 12px;color:#dbdee1;cursor:pointer;font:inherit;font-size:.85rem}
.ps-ttab .ps-ico{color:#1abc9c}
.ps-ttab.on{border-color:#1abc9c;background:#1d3b36;color:#fff}
.ps-ttab.add{border-style:dashed;color:var(--ps-muted)}
.ps-ttab.add .ps-ico{color:var(--ps-muted)}
.ps-ttab .ps-tw{color:#f0b232}
.ps-canvas{background-color:var(--ps-bg);background-image:radial-gradient(#33363c 1px,transparent 1px);background-size:18px 18px;border:1px solid #333;border-radius:8px;padding:18px 14px;height:calc(100vh - 110px);min-height:560px;overflow:auto;cursor:grab}
.ps-canvas.panning{cursor:grabbing;user-select:none}
.ps-canvas .ps-node,.ps-canvas button,.ps-canvas .ps-empty{cursor:pointer}
.ps-editor{width:calc(100vw - 48px);max-width:none;margin-left:calc(50% - 50vw + 24px);box-sizing:border-box}
@media(max-width:1240px){.ps-editor{width:auto;margin-left:0}}
.ps-root.ps-full{width:auto;margin-left:0;position:fixed;inset:0;z-index:110;background:#1e1f22;padding:10px 12px;overflow:auto}
.ps-root.ps-full .ps-canvas{height:calc(100vh - 130px)}
.ps-ctools{display:flex;gap:4px;align-items:center;margin-left:auto}
.ps-ctools .ps-zoom{font-size:.78rem;color:var(--ps-muted);min-width:42px;text-align:center}
.ps-ctools .ps-iconbtn{width:28px;height:28px}
.ps-ctools .ps-iconbtn.on{border-color:var(--ps-accent);color:#fff}
.ps-stack{display:flex;flex-direction:column;align-items:center;min-width:240px;width:100%}
.ps-node{position:relative;width:100%;max-width:440px;background:var(--ps-card);border:1px solid var(--ps-line);border-left:4px solid var(--c);border-radius:8px;padding:8px 64px 8px 10px;cursor:pointer;color:#dbdee1;text-align:left;font:inherit}
.ps-node:hover{border-color:var(--c)}
.ps-node.sel{box-shadow:0 0 0 2px var(--c)}
.ps-node.drag{opacity:.4}
.ps-node.bad{border-color:#f23f43!important}
.ps-node.bad .ps-nt::after{content:'';width:8px;height:8px;border-radius:50%;background:#f23f43;margin-left:auto;margin-right:4px}
.ps-nt{display:flex;align-items:center;gap:8px;font-weight:600;font-size:.9rem;color:#fff}
.ps-nt .ps-ico{color:var(--c);flex:none}
.ps-ns{font-size:.82rem;color:#b5bac1;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ps-nact{position:absolute;top:7px;right:6px;display:none;gap:3px}
.ps-node:hover .ps-nact,.ps-node.sel .ps-nact{display:flex}
.ps-iconbtn{background:#1e1f22;border:1px solid var(--ps-line);color:#b5bac1;border-radius:4px;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
.ps-iconbtn:hover{color:#fff;border-color:#777}
.ps-trignode{background:#1d3b36}
.ps-pages{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:10px}
.ps-flows{display:flex;gap:28px;align-items:flex-start;width:max-content}
.ps-flow{flex:0 0 auto;min-width:344px;background:rgba(30,31,34,.72);border:1px solid #3a3c42;border-radius:10px;padding:10px 12px 6px;display:flex;flex-direction:column;align-items:center}
.ps-flow.sel{border-color:#5865F2}
.ps-flow .ps-node{width:320px;max-width:none;flex:none}
.ps-flow .ps-branch>.ps-node{width:280px}
.ps-flow>.ps-fhead,.ps-flow>.ps-inputs{align-self:stretch}
.ps-fhead{display:flex;align-items:center;gap:6px;width:100%;background:none;border:0;color:#fff;font:inherit;font-weight:600;cursor:pointer;padding:2px 2px 8px;text-align:left}
.ps-fhead .ps-ico{color:#8ea1e1}
.ps-fhead .ps-tw{color:#f0b232;margin-left:auto}
.ps-starts{display:flex;flex-direction:column;gap:6px;align-items:center}
.ps-starts .ps-addtrig{width:320px}
.ps-starts .ps-trignode{padding-right:10px}
.ps-starts .ps-tw{position:absolute;right:8px;top:8px;color:#f0b232}
.ps-addtrig{border:1px dashed var(--ps-line);background:none;color:var(--ps-muted);border-radius:8px;padding:5px 8px;font:inherit;font-size:.82rem;cursor:pointer;text-align:left;display:flex;gap:6px;align-items:center}
.ps-addtrig:hover{color:#fff;border-color:#1abc9c}
.ps-inputs{display:flex;gap:4px;flex-wrap:wrap;margin:8px 0 2px;font-size:.78rem;color:var(--ps-muted);align-items:center}
.ps-inputs .ps-badge{margin:0}
.ps-newflow{flex:0 0 220px;align-self:stretch;min-height:120px;border:1px dashed var(--ps-line);border-radius:10px;background:none;color:var(--ps-muted);font:inherit;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:12px}
.ps-newflow:hover{color:#fff;border-color:#1abc9c}
.ps-fill{border:1px solid var(--ps-line);border-radius:8px;padding:8px;margin:6px 0;background:var(--ps-card)}
.ps-fill.missing{border-color:#a8781c}
.ps-fill.bad{border-color:#a33}
.ps-fill .ps-fst{font-size:.8rem;margin-top:4px}
.ps-fill .ps-fst.ok{color:#3ba55d}
.ps-fill .ps-fst.wrn{color:#f0b232}
.ps-fill .ps-fst.err{color:#f3a0a0}
.ps-fixes{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
.ps-slot{width:2px;height:24px;background:var(--ps-line);position:relative;display:flex;align-items:center;justify-content:center;flex:none}
.ps-slot.end{height:34px}
.ps-plus{position:absolute;width:22px;height:22px;border-radius:50%;background:#1e1f22;border:1px solid var(--ps-line);color:var(--ps-muted);display:none;align-items:center;justify-content:center;cursor:pointer;padding:0;z-index:2}
.ps-slot:hover .ps-plus,.ps-slot.end .ps-plus,.ps-slot.over .ps-plus{display:flex}
.ps-slot.over{background:var(--ps-accent)}
.ps-slot.over .ps-plus{border-color:var(--ps-accent);color:#fff}
.ps-branches{display:flex;gap:16px;width:100%;justify-content:center;align-items:stretch;padding-top:16px;margin-bottom:16px}
.ps-branch{flex:1 0 auto;min-width:300px;display:flex;flex-direction:column;align-items:center;border:1px dashed #4a4d55;border-radius:8px;padding:8px 8px 0;position:relative;background:rgba(17,18,20,.35)}
.ps-branch::before{content:'';position:absolute;left:50%;top:-17px;width:2px;height:16px;margin-left:-1px;background:var(--ps-line)}
.ps-branch::after{content:'';position:absolute;top:-17px;height:2px;left:-9px;right:-9px;background:var(--ps-line)}
.ps-branch:first-child::after{left:50%}
.ps-branch:last-child::after{right:50%}
.ps-branch:only-child::after{display:none}
.ps-bj{flex:1 0 8px;width:2px;background:var(--ps-line)}
.ps-bj::before{content:'';position:absolute;left:50%;bottom:-17px;width:2px;height:16px;margin-left:-1px;background:var(--ps-line)}
.ps-bj::after{content:'';position:absolute;bottom:-17px;height:2px;left:-9px;right:-9px;background:var(--ps-line)}
.ps-branch:first-child .ps-bj::after{left:50%}
.ps-branch:last-child .ps-bj::after{right:50%}
.ps-branch:only-child .ps-bj::after{display:none}
.ps-blabel{font-size:.75rem;font-weight:700;padding:1px 10px;border-radius:10px}
.ps-branch.yes .ps-blabel{background:#244a33;color:#9fe0b4}
.ps-branch.no .ps-blabel{background:#4a2b2b;color:#f0b0b0}
.ps-branch.loop .ps-blabel{background:#2b3a55;color:#a9c4f5}
.ps-branch.wait .ps-blabel{background:#4a3f22;color:#f0d79a}
.ps-empty{font-size:.8rem;color:var(--ps-muted);border:1px dashed #4a4d55;border-radius:6px;padding:8px 12px;text-align:center;width:100%;max-width:440px}
.ps-empty.over{border-color:var(--ps-accent);color:#fff}
.ps-empty .ps-plus{display:inline-flex;position:static;vertical-align:middle;margin-left:4px}
.ps-insp{position:sticky;top:8px;max-height:calc(100vh - 16px);overflow:auto}
.ps-insp h3{display:flex;align-items:center;gap:8px;margin:0 0 4px;font-size:1rem;color:#fff}
.ps-insp h3 .ps-ico{color:var(--c)}
.ps-desc{color:var(--ps-muted);font-size:.85rem;margin-bottom:12px}
.ps-f{margin-bottom:14px}
.ps-flabel{display:block;font-size:.8rem;font-weight:600;color:#b5bac1;margin-bottom:4px}
.ps-help{font-size:.78rem;color:var(--ps-muted);margin-top:3px}
.ps-root input[type=text],.ps-root input[type=number],.ps-root input[type=search],.ps-root select,.ps-root textarea{background:#1e1f22;border:1px solid var(--ps-line);color:#dbdee1;border-radius:5px;padding:6px 8px;font:inherit;font-size:.9rem;max-width:100%}
.ps-root input:focus,.ps-root select:focus,.ps-root textarea:focus{outline:none;border-color:var(--ps-accent)}
.ps-wide{width:100%}
.ps-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:6px}
.ps-row>*{min-width:0}
.ps-card2{background:#232428;border:1px solid var(--ps-line);border-radius:6px;padding:8px;margin-bottom:6px}
.ps-pgrid{display:grid;grid-template-columns:minmax(0,1fr) minmax(280px,440px);gap:16px;align-items:start}
@media (max-width:900px){.ps-pgrid{grid-template-columns:1fr}}
.ps-pnav{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}
.ps-pnav button{background:#2b2d31;border:1px solid var(--ps-line);color:#dbdee1;border-radius:6px;padding:5px 10px;cursor:pointer;font:inherit;font-size:.85rem}
.ps-pnav button.on{border-color:var(--ps-accent);color:#fff}
.ps-psub{font-size:.75rem;color:var(--ps-muted);text-transform:uppercase;letter-spacing:.04em;margin:10px 0 4px}
.ps-pitem{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:6px 0;border-top:1px solid #3f4147}
.ps-pitem .ps-mbtn{flex:none}
.ps-pfoot{font-size:.78rem;color:#949ba4;margin-top:6px}
.ps-rt{border:1px solid var(--ps-line);border-radius:6px;background:#1e1f22}
.ps-rt:focus-within{border-color:var(--ps-accent)}
.ps-tool{display:flex;gap:2px;flex-wrap:wrap;align-items:center;padding:4px;border-bottom:1px solid var(--ps-line)}
.ps-tool button,.ps-tool select{background:transparent;border:0;color:#b5bac1;border-radius:4px;min-width:26px;height:26px;padding:0 6px;cursor:pointer;font:inherit;font-size:.85rem}
.ps-tool select{border:0!important;padding:0 4px!important}
.ps-tool button:hover{background:#35373c;color:#fff}
.ps-tool button.on{background:#3c4270;color:#fff}
.ps-tool .ps-sep{width:1px;height:18px;background:var(--ps-line);margin:0 4px}
.ps-tool .ps-sp{flex:1}
.ps-ce{min-height:30px;padding:7px 9px;outline:none;color:#dbdee1;white-space:pre-wrap;word-break:break-word;line-height:1.45;cursor:text}
.ps-ce.multi{min-height:90px}
.ps-ce:empty::before{content:attr(data-placeholder);color:#6d717a}
.ps-ce blockquote,.ps-msg blockquote{border-left:4px solid #4e5058;margin:2px 0;padding-left:8px}
.ps-ce h1,.ps-msg h1{font-size:1.4em;margin:4px 0;color:#fff}.ps-ce h2,.ps-msg h2{font-size:1.2em;margin:4px 0;color:#fff}.ps-ce h3,.ps-msg h3{font-size:1.05em;margin:4px 0;color:#fff}
.ps-ce ul,.ps-msg ul{margin:2px 0;padding-left:22px}
.ps-ce code,.ps-msg code{background:#2b2d31;border-radius:3px;padding:0 3px;font-family:Consolas,monospace;font-size:.88em}
.ps-spoiler{background:#4e5058;border-radius:3px;padding:0 2px}
.ps-val{background:#2b2d31;border:1px solid #3f4147;border-radius:4px;padding:0 5px;font-family:Consolas,monospace;font-size:.86em;color:#e3e5e8;white-space:nowrap}
.ps-tool button.on{background:#4e5058;color:#fff}
.ps-msg .ps-spoiler{background:#1e1f22;color:transparent}
.ps-msg .ps-spoiler:hover{color:inherit;background:#3a3c42}
.ps-chip{display:inline-block;background:#3c4270;color:#c9cdfb;border-radius:4px;padding:0 6px;margin:0 1px;font-size:.88em;line-height:1.5;white-space:nowrap;cursor:default;vertical-align:baseline}
.ps-chip.unknown{background:#5a3030;color:#f3c0c0}
.ps-rawta{display:block;width:100%;border:0!important;border-top:1px solid var(--ps-line)!important;border-radius:0 0 6px 6px!important;font-family:Consolas,monospace!important;font-size:.85rem!important;min-height:70px;resize:vertical}
.ps-rawta.alone{border-top:0!important}
.ps-single{display:flex;align-items:stretch;border:1px solid var(--ps-line);border-radius:6px;background:#1e1f22}
.ps-single:focus-within{border-color:var(--ps-accent)}
.ps-single .ps-ce{flex:1;min-width:0;white-space:nowrap;overflow-x:auto;min-height:32px}
.ps-insbtn{display:inline-flex;align-items:center;gap:4px;border:0;border-left:1px solid var(--ps-line);background:transparent;color:#b5bac1;padding:0 9px;cursor:pointer;font:inherit;font-size:.8rem;white-space:nowrap}
.ps-tool .ps-insbtn{border:1px solid var(--ps-line);border-radius:4px;height:26px}
.ps-insbtn:hover{color:#fff;background:#35373c}
.ps-menuwrap{position:relative;display:inline-flex}
.ps-menu{position:fixed;z-index:10050;max-height:360px;overflow:auto;background:#111214;border:1px solid #3f4147;border-radius:8px;padding:6px;box-shadow:0 8px 24px rgba(0,0,0,.5);text-align:left;font-family:inherit;color:#dbdee1}
.ps-menu,.ps-menu *{box-sizing:border-box}
.ps-menu input[type=search]{width:100%;margin-bottom:6px;background:#1e1f22;border:1px solid #3f4147;color:#dbdee1;border-radius:5px;padding:6px 8px;font:inherit;font-size:.9rem}
.ps-menu input[type=search]:focus{outline:none;border-color:#5865F2}
.ps-mg{font-size:.7rem;font-weight:700;color:#949ba4;margin:8px 6px 2px;text-transform:none}
.ps-mi{display:flex;gap:8px;align-items:flex-start;width:100%;height:auto;min-height:0;text-align:left;background:transparent;border:0;color:#dbdee1;padding:6px 8px;border-radius:4px;cursor:pointer;font:inherit;font-size:.85rem;line-height:1.3;white-space:normal}
.ps-mi:hover,.ps-mi:focus{background:#35373c;outline:none}
.ps-mi>span{display:block;min-width:0}
.ps-mi small{display:block;color:#949ba4;font-size:.75rem;margin-top:1px}
.ps-mi .ps-ico{color:var(--c,#b5bac1);margin-top:2px;flex:none}
.ps-prevhead{display:flex;align-items:center;justify-content:space-between;margin-top:10px}
.ps-msg{background:#313338;border-radius:8px;padding:10px 12px;display:flex;gap:10px;margin-top:6px}
.ps-avatar{width:36px;height:36px;border-radius:50%;background:linear-gradient(135deg,#5865F2,#eb459e);flex:none}
.ps-mbody{flex:1;min-width:0;color:#dbdee1;font-size:.92rem;line-height:1.4}
.ps-mname{color:#fff;font-weight:600;font-size:.92rem}
.ps-app{background:#5865F2;color:#fff;font-size:.62rem;font-weight:700;border-radius:3px;padding:0 4px;margin-left:4px;vertical-align:middle}
.ps-mtime{color:var(--ps-muted);font-size:.72rem;margin-left:6px}
.ps-mtext{white-space:pre-wrap;word-break:break-word}
.ps-mtext div{min-height:1.4em}
.ps-mention{background:rgba(88,101,242,.3);color:#c9cdfb;border-radius:3px;padding:0 2px}
.ps-embed{border-left:4px solid var(--ec,#5865F2);background:#2b2d31;border-radius:4px;padding:8px 12px;margin-top:6px;max-width:440px}
.ps-et{color:#fff;font-weight:600;margin-bottom:2px}
.ps-ef{color:var(--ps-muted);font-size:.75rem;margin-top:6px}
.ps-eimg{margin-top:8px;height:90px;border-radius:4px;background:#1e1f22;color:var(--ps-muted);display:flex;align-items:center;justify-content:center;font-size:.75rem}
.ps-mbtns{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.ps-mbtn{font-size:.85rem;padding:4px 14px;border-radius:4px;color:#fff;background:#4e5058}
.ps-mbtn.primary{background:#5865F2}.ps-mbtn.success{background:#248046}.ps-mbtn.danger{background:#da373c}
.ps-mselect{display:flex;justify-content:space-between;align-items:center;max-width:360px;margin-top:8px;padding:8px 10px;border-radius:4px;background:#1e1f22;border:1px solid #1e1f22;color:#949ba4;font-size:.85rem}
.ps-mselect::after{content:'';width:7px;height:7px;border-right:2px solid #b5bac1;border-bottom:2px solid #b5bac1;transform:rotate(45deg) translateY(-2px)}
.ps-mform{margin-top:8px;max-width:360px;border-radius:6px;background:#313338;border:1px solid #1e1f22;padding:10px 12px;font-size:.82rem}
.ps-mform .ps-mft{font-weight:700;color:#f2f3f5;margin-bottom:6px}
.ps-mform .ps-mfl{font-size:.7rem;font-weight:700;text-transform:uppercase;color:#b5bac1;margin-top:6px}
.ps-mform .ps-mfi{background:#1e1f22;border-radius:3px;padding:6px 8px;color:#6d717a;margin-top:3px}
.ps-mform .ps-mfi.tall{height:44px}
.ps-mform .ps-mfd{font-size:.72rem;color:#949ba4;margin-top:2px}
.ps-mform .ps-mfsel{display:flex;justify-content:space-between}
.ps-mform .ps-mfo{display:flex;align-items:center;gap:8px;color:#dbdee1;margin-top:4px}
.ps-mform .ps-mfo small{color:#949ba4}
.ps-mform .ps-mfdot{width:14px;height:14px;border-radius:50%;border:2px solid #80848e;flex:none}
.ps-mform .ps-mfbox{width:14px;height:14px;border-radius:3px;border:2px solid #80848e;flex:none}
.ps-mform .ps-mftick{display:flex;align-items:center;gap:8px;color:#dbdee1;margin-top:8px;font-weight:600}
.ps-listsrc{margin-top:6px}
.ps-eph{font-size:.75rem;color:var(--ps-muted);margin-top:6px}
.ps-scope{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.ps-scope button{text-align:left;background:#1e1f22;border:1px solid var(--ps-line);border-radius:6px;padding:8px;color:#b5bac1;cursor:pointer;font:inherit;font-size:.8rem}
.ps-scope button strong{display:block;color:#fff;font-size:.88rem;margin-bottom:2px}
.ps-scope button.on{border-color:var(--ps-accent);background:#262a4a}
.ps-issues{background:#2a2a2a;border:1px solid #333;border-radius:8px;padding:8px 12px;margin-bottom:10px}
.ps-issue{display:flex;gap:8px;align-items:flex-start;padding:3px 0;font-size:.88rem;background:none;border:0;color:#dbdee1;text-align:left;cursor:pointer;font-family:inherit;width:100%}
.ps-issue.err .ps-ico{color:#f23f43;flex:none;margin-top:3px}.ps-issue.wrn .ps-ico{color:#f0b232;flex:none;margin-top:3px}
.ps-issue:hover span{text-decoration:underline}
.ps-allgood{display:flex;gap:8px;align-items:center;color:#7fd69a;font-size:.9rem}
.ps-runs{display:grid;gap:6px}
.ps-run{background:var(--ps-card);border:1px solid var(--ps-line);border-radius:8px;padding:8px 10px}
.ps-rt1{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:.88rem}
.ps-dot{width:9px;height:9px;border-radius:50%;background:#3ba55d;flex:none}
.ps-dot.bad{background:#f23f43}
.ps-run ol{margin:6px 0 0;padding-left:22px;font-size:.82rem;color:#b5bac1}
.ps-devtabs{display:flex;gap:4px;margin-bottom:12px;border-bottom:1px solid #333}
.ps-devtabs button{background:transparent;border:0;border-bottom:2px solid transparent;color:#999;padding:8px 14px;cursor:pointer;font:inherit;font-size:.92rem}
.ps-devtabs button.on{color:#fff;border-bottom-color:#5865F2}
.ps-modal{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:130;display:flex;align-items:center;justify-content:center;padding:16px}
.ps-modal>div{background:#2b2d31;border:1px solid var(--ps-line);border-radius:10px;padding:16px;width:min(680px,100%);max-height:90vh;overflow:auto}
.ps-modal h3{margin:0 0 10px;color:#fff}
.ps-color{display:flex;gap:6px;align-items:center}
.ps-color input[type=color]{width:34px;height:30px;padding:0;border:1px solid var(--ps-line);border-radius:5px;background:#1e1f22}
.ps-link{background:none;border:0;color:#00a8fc;cursor:pointer;padding:0;font:inherit;font-size:.8rem}
.ps-link:hover{text-decoration:underline}
.ps-designer{position:fixed;inset:0;z-index:120;background:#1e1f22;display:flex;flex-direction:column}
.ps-dhead{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--ps-line);background:#2b2d31}
.ps-dhead>strong{color:#fff;font-size:1rem}
.ps-dbody{flex:1;display:grid;grid-template-columns:minmax(0,1fr) 360px;min-height:0}
.ps-dstage{overflow:auto;padding:36px 24px 28px;background-color:#18191c;background-image:radial-gradient(#2a2c31 1px,transparent 1px);background-size:18px 18px;display:flex;flex-direction:column;align-items:center}
.ps-dstage>*{width:100%;max-width:780px;flex:none}
.ps-dstage .ps-msg{border:1px solid #3f4147;box-shadow:0 8px 24px rgba(0,0,0,.45);padding:14px 16px}
.ps-dstage .ps-mbody{color:#dbdee1}
.ps-mxtools{position:absolute;top:-34px;right:-4px;display:flex;gap:2px;background:#111214;border:1px solid #5865F2;border-radius:6px;padding:2px;z-index:6;box-shadow:0 4px 12px rgba(0,0,0,.5)}
.ps-mxtools .ps-iconbtn{width:26px;height:26px}
.ps-mxtools .ps-mxname{font-size:.72rem;color:#c9cdfb;padding:0 6px;align-self:center;white-space:nowrap}
.ps-msg.panel{border-left:4px solid #9b59b6}
.ps-emoji{display:inline-flex;gap:4px;align-items:center}
.ps-emoji input{width:110px}
.ps-emojigrid{display:grid;grid-template-columns:repeat(8,1fr);gap:2px;padding:4px}
.ps-emojigrid button{background:transparent;border:0;border-radius:4px;font-size:1.15rem;line-height:1;padding:5px;cursor:pointer}
.ps-emojigrid button:hover{background:#35373c}
.ps-memoji{margin-right:4px}
.ps-memoji img,img.ps-cemoji{width:1.2em;height:1.2em;vertical-align:-.25em;object-fit:contain}
.ps-time{background:rgba(255,255,255,.07);border-radius:3px;padding:0 3px}
.ps-panelhead{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:.78rem;color:#d7b8e8;margin:-2px 0 8px;padding-bottom:6px;border-bottom:1px dashed rgba(155,89,182,.45)}
.ps-panelhead strong{color:#fff;font-weight:600}
.ps-panelhead .ps-help{margin:0}
.ps-dside{overflow:auto;padding:14px 16px;border-left:1px solid var(--ps-line);background:#2b2d31}
.ps-dissues{margin-top:16px;display:grid;gap:4px}
.ps-meters{display:flex;gap:6px;flex-wrap:wrap}
.ps-meter{font-size:.75rem;color:#b5bac1;background:#1e1f22;border:1px solid var(--ps-line);border-radius:10px;padding:2px 8px}
.ps-meter strong{color:#fff}
.ps-meter.near{border-color:#f0b232}
.ps-meter.over{border-color:#f23f43;color:#f23f43}
.ps-mprophead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;color:#fff}
.ps-mtools{display:flex;gap:2px}
.ps-mx{position:relative;border-radius:4px;outline:1px dashed transparent;outline-offset:2px;cursor:pointer}
.ps-mclick .ps-mx{cursor:pointer}
.ps-dstage .ps-mx:hover,.ps-mclick .ps-mx:hover{outline-color:rgba(88,101,242,.6)}
.ps-mx.sel{outline:2px solid #5865F2 !important}
.ps-mx.within{outline-color:rgba(88,101,242,.35)}
.ps-mcontent{margin:2px 0}
.ps-mrow{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
.ps-panelnav{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px;padding-top:8px;border-top:1px dashed #4e5058;opacity:.8}
.ps-lprev{display:grid;gap:6px;margin-top:8px;padding:10px 12px;border-left:3px solid #9b59b6;background:rgba(155,89,182,.08);border-radius:4px;max-width:560px}
.ps-litem{display:flex;align-items:center;justify-content:space-between;gap:10px}
.ps-panelset{margin-top:10px;padding:10px 12px;border:1px solid rgba(155,89,182,.4);border-radius:6px}
.ps-idlist{display:grid;gap:4px}
.ps-access{margin-top:10px;padding-top:8px;border-top:1px solid var(--ps-line,#3f4147)}
.ps-setting{display:grid;gap:6px}
.ps-setprev-box{border:1px solid var(--ps-line,#3f4147);border-left:3px solid #5865F2;border-radius:6px;padding:10px;display:grid;gap:8px;background:rgba(0,0,0,.12)}
.ps-setprev-title{font-weight:600}
.ps-setprev-tabs{display:flex;gap:6px;flex-wrap:wrap}
.ps-setprev-tabs span{font-size:12px;padding:2px 8px;border-radius:10px;background:rgba(255,255,255,.06)}
.ps-setprev-tabs span.on{background:#5865F2;color:#fff}
.ps-setprev-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px}
.ps-setprev-row div div{color:#b5bac1;font-size:12px}
.ps-setprev-btn,.ps-setprev-actions span{font-size:12px;padding:3px 10px;border-radius:4px;background:#4e5058;color:#fff}
.ps-setprev-actions{display:flex;gap:6px}
.ps-setprev-actions span:first-child{background:#248046}
.ps-mrow .ps-mselect{flex:1;max-width:400px}
.ps-maddrow{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0 2px}
.ps-maddbtn{display:inline-flex;gap:4px;align-items:center;background:transparent;border:1px dashed #4e5058;color:#b5bac1;border-radius:4px;padding:3px 8px;font:inherit;font-size:.78rem;cursor:pointer}
.ps-maddbtn:hover{border-color:#5865F2;color:#fff}
.ps-madd{display:inline-block}
.ps-inplace{background:#1e1f22;border-radius:4px;cursor:text}
.ps-embed2{display:block;max-width:520px}
.ps-ebody{display:flex;gap:12px}
.ps-emain{flex:1;min-width:0;display:grid;gap:4px}
.ps-eauthor{display:flex;gap:6px;align-items:center;font-size:.85rem;font-weight:600;color:#fff}
.ps-eaicon,.ps-eficon{width:20px;height:20px;border-radius:50%;object-fit:cover}
.ps-et{font-weight:700;color:#fff}
.ps-et.linked{color:#00a8fc}
.ps-efields{display:flex;flex-wrap:wrap;gap:8px 12px}
.ps-efield{flex:1 1 100%;min-width:0}
.ps-efield.inline{flex:1 1 28%}
.ps-efn{font-weight:700;color:#fff;font-size:.85rem}
.ps-ethumb{width:80px;height:80px;border-radius:4px;object-fit:cover;flex:none}
.ps-eimage{display:block;max-width:100%;max-height:300px;border-radius:4px;margin-top:10px;object-fit:cover}
.ps-noimg{display:flex;align-items:center;justify-content:center;background:#1e1f22;border:1px dashed #4e5058;color:#80848e;font-size:.72rem;text-align:center;padding:6px}
.ps-ethumb.ps-noimg{width:80px;height:80px}
.ps-eimage.ps-noimg{height:120px}
.ps-ef{display:flex;gap:6px;align-items:center;font-size:.75rem;color:#b5bac1;margin-top:8px}
.ps-v2{display:grid;gap:8px;max-width:560px}
.ps-v2box{border-left:4px solid var(--ec);background:#2b2d31;border-radius:6px;padding:12px 14px;display:grid;gap:8px}
.ps-v2box.spoiler{filter:saturate(.7)}
.ps-v2section{display:flex;gap:12px;align-items:flex-start}
.ps-v2stext{flex:1;min-width:0}
.ps-v2thumb{width:72px;height:72px;border-radius:4px;object-fit:cover;flex:none}
.ps-v2sep hr{border:0;border-top:1px solid #4e5058;margin:2px 0}
.ps-v2sep.large hr{margin:10px 0}
.ps-v2sep.blank hr{border-top-color:transparent}
.ps-v2gallery{display:grid;gap:4px;grid-template-columns:repeat(2,1fr)}
.ps-v2gallery.n1,.ps-v2gallery.n0{grid-template-columns:1fr}
.ps-v2gallery.n3,.ps-v2gallery.n4{grid-template-columns:repeat(2,1fr)}
.ps-v2img{width:100%;height:140px;object-fit:cover;border-radius:4px}
.ps-mclick{border-radius:8px}
@media (max-width:800px){.ps-dbody{grid-template-columns:1fr;grid-template-rows:1fr auto}.ps-dside{border-left:0;border-top:1px solid var(--ps-line);max-height:45vh}}
`;

(function psInjectStyles() {
  if (typeof document === 'undefined' || document.getElementById('ps-styles')) return;
  const el = document.createElement('style');
  el.id = 'ps-styles';
  el.textContent = PS_CSS;
  document.head.appendChild(el);
})();

const PS_ICON_PATHS = {
  flow: 'M3 2.5h4v3H3zM9 10.5h4v3H9zM5 5.5v2.5h6v2.5',
  page: 'M4 2h6l3 3v9H4zM10 2v3h3',
  slash: 'M10.5 2.5 5.5 13.5',
  pointer: 'M4 2.5v10l2.8-2.6 1.9 4.1 1.8-.8-1.9-4.1h3.9z',
  smile: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12M5.5 9.5c.6 1 1.4 1.5 2.5 1.5s1.9-.5 2.5-1.5M6 6.5v.5M10 6.5v.5',
  power: 'M8 2v6M4.8 4.2a5 5 0 1 0 6.4 0',
  message: 'M2.5 3.5h11v7.5H7L4 13.5V11H2.5z',
  userPlus: 'M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M1.5 13.5c.5-2.6 2.3-4 4.5-4s4 1.4 4.5 4M12.5 5v4M10.5 7h4',
  userMinus: 'M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M1.5 13.5c.5-2.6 2.3-4 4.5-4s4 1.4 4.5 4M10.5 7h4',
  button: 'M4 5h8a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM6 8h4',
  menu: 'M3 4h10a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM10 5.5l1 1 1-1M3 10.5h8M3 13h6',
  form: 'M4 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM5 5h6M5 7.5h6v2H5zM5 12h3',
  reply: 'M6 4 2 8l4 4M2 8h7a4 4 0 0 1 4 4v1',
  send: 'M2 8 14 2l-4 12-2-5zM8 9l6-7',
  mail: 'M2.5 3.5h11v9h-11zM2.5 4.5 8 9l5.5-4.5',
  database: 'M3 4c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2zM3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2',
  tag: 'M2 2h6l6 6-6 6-6-6zM5.5 5.5h.01',
  shuffle: 'M2 4h3l6 8h3M2 12h3l1.5-2M9.5 6 11 4h3M12 2l2 2-2 2M12 10l2 2-2 2',
  branch: 'M4 2.5v11M4 6c0 2 8 1 8 4.5V13.5M12 2.5v1',
  clock: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.5V8l2.5 1.5',
  stop: 'M3.5 3.5h9v9h-9z',
  note: 'M3 2h7l3 3v9H3zM5.5 7h5M5.5 10h5',
  warning: 'M8 2 1.5 13.5h13zM8 6.5V10M8 12v.01',
  error: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM5.5 5.5l5 5M10.5 5.5l-5 5',
  plus: 'M8 3v10M3 8h10',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 9h6l.5-9',
  copy: 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3',
  back: 'M10 3 5 8l5 5',
  bolt: 'M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z',
  check: 'M3 8.5 6.5 12 13 4.5',
  insert: 'M5 3H3v10h2M11 3h2v10h-2M8 5.5v5M5.5 8h5',
  listadd: 'M2.5 4h7M2.5 8h7M2.5 12h4M12 9.5v5M9.5 12h5',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.5 10.5l3.5 3.5',
  edit: 'M10.5 2.5l3 3-8 8h-3v-3zM9 4l3 3',
  hash: 'M6 2.5 5 13.5M11 2.5l-1 11M2.5 6h11M2 10h11',
  calc: 'M3.5 2h9v12h-9zM5.5 4.5h5M5.5 8h1M9.5 8h1M5.5 11h1M9.5 11h1',
  repeat: 'M3 7V5.5A1.5 1.5 0 0 1 4.5 4H12M10 2l2 2-2 2M13 9v1.5a1.5 1.5 0 0 1-1.5 1.5H4M6 14l-2-2 2-2',
  textadd: 'M2.5 4h7M2.5 8h7M2.5 12h4M12 9v5M9.5 11.5h5',
  calendar: 'M2.5 3.5h11v10h-11zM2.5 6.5h11M5.5 2v3M10.5 2v3M5 9h1.5M9 9h1.5M5 11.5h1.5',
  alarm: 'M8 14a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM8 6.5V9l1.5 1.5M2.5 4 4.5 2M13.5 4l-2-2',
  alarmOff: 'M8 14a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM6 7l4 4M10 7l-4 4M2.5 4 4.5 2M13.5 4l-2-2',
  hourglass: 'M4 2h8M4 14h8M5 2c0 3 6 3 6 6s-6 3-6 6M11 2c0 3-6 3-6 6s6 3 6 6',
  list: 'M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01',
  image: 'M2.5 3h11v10h-11zM2.5 11l3.5-3.5 3 3 2-2 2.5 2.5M10.5 6h.01',
  line: 'M2 8h12M2 4.5h12M2 11.5h12',
  box: 'M3 2.5h10a.5.5 0 0 1 .5.5v10a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5zM2.5 2.5v11',
  up: 'M4 10l4-4 4 4',
  down: 'M4 6l4 4 4-4',
  expand: 'M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9',
};

function PsIcon({ name, size = 16 }) {
  return (
    <svg className="ps-ico" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PS_ICON_PATHS[name] || PS_ICON_PATHS.bolt} />
    </svg>
  );
}

async function psSend(endpoint, body, kind) {
  const { res, json } = await sendChange(`/api/plugins${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': PS_CONTENT_TYPE },
    body: JSON.stringify(body),
  }, kind);
  const err = res.ok ? null : httpError(res, json);
  if (err && answerLost(err)) throw err;
  return json;
}

function psClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function psNextId(prefix, taken) {
  let n = 1;
  while (taken.includes(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

function psFieldVisible(field, value) {
  if (!field.showWhen) return true;
  return field.showWhen.in.includes(String(value?.[field.showWhen.key] ?? ''));
}

function psEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---- Block paths: [index] or [index, 'then', index, ...]; a list path drops the last index.

function psListAt(root, listPath) {
  let list = root;
  for (let k = 0; k < listPath.length; k += 2) list = (list[listPath[k]] || {})[listPath[k + 1]] || [];
  return list;
}

function psUpdateList(root, listPath, fn) {
  if (listPath.length === 0) return fn(root);
  const [i, key, ...rest] = listPath;
  return root.map((b, j) => (j === i ? { ...b, [key]: psUpdateList(b[key] || [], rest, fn) } : b));
}

function psGetBlock(root, path) {
  return psListAt(root, path.slice(0, -1))[path[path.length - 1]];
}

function psSetBlock(root, path, next) {
  const last = path[path.length - 1];
  return psUpdateList(root, path.slice(0, -1), list => list.map((b, j) => (j === last ? next : b)));
}

function psRemoveBlock(root, path) {
  const last = path[path.length - 1];
  return psUpdateList(root, path.slice(0, -1), list => list.filter((_, j) => j !== last));
}

function psInsertBlock(root, listPath, index, block) {
  return psUpdateList(root, listPath, list => [...list.slice(0, index), block, ...list.slice(index)]);
}

function psSamePath(a, b) {
  return !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);
}

function psStartsWith(path, prefix) {
  return prefix.length <= path.length && prefix.every((x, i) => x === path[i]);
}

/** Moves a block and answers [newRoot, newPath], or null when it would land inside itself. */
function psMoveBlock(root, from, toList, toIndex) {
  if (psStartsWith(toList, from)) return null;
  const block = psGetBlock(root, from);
  const fromList = from.slice(0, -1);
  const fromIndex = from[from.length - 1];
  const target = toList.slice();
  let index = toIndex;
  if (psSamePath(fromList, toList) && fromIndex < toIndex) index -= 1;
  // A list inside a later sibling of the moved block moves up by one once the block is gone.
  if (target.length > fromList.length && psStartsWith(target, fromList) && target[fromList.length] > fromIndex) {
    target[fromList.length] -= 1;
  }
  const next = psInsertBlock(psRemoveBlock(root, from), target, index, block);
  return [next, [...target, index]];
}

/**
 * "triggers[0].actions[1].then[0].content" to { trigger: 0, path: [1, 'then', 0] },
 * "flows[2].actions[0]" to { flow: 2, path: [0] } and "triggers[1].fill.member" to { trigger: 1, path: [], fill: 'member' }.
 */
function psIssueTarget(issuePath) {
  const m = /^(triggers|flows)\[(\d+)\](.*)$/.exec(issuePath || '');
  if (!m) return null;
  const path = [];
  const re = /\.(actions|then|else)\[(\d+)\]/g;
  let x;
  while ((x = re.exec(m[3]))) {
    if (x[1] !== 'actions') path.push(x[1]);
    path.push(Number(x[2]));
  }
  if (m[1] === 'flows') return { flow: Number(m[2]), path, inputs: /^\.inputs/.test(m[3]) };
  const fill = /^\.fill\.([a-z0-9_]+)/.exec(m[3]);
  return fill ? { trigger: Number(m[2]), path, fill: fill[1] } : { trigger: Number(m[2]), path };
}

// ---- Flows

/** The editor works on flows: a trigger that carries its own blocks becomes a flow of its own. */
function psToFlows(plugin) {
  const flows = (plugin.flows || []).map(f => ({ ...f, inputs: f.inputs || [], actions: psUpgradeBlocks(f.actions || []) }));
  const ids = flows.map(f => f.id);
  const triggers = (plugin.triggers || []).map(t => {
    if (t.flow) return t;
    const base = String(t.id || 'flow').toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 30) || 'flow';
    const id = ids.includes(base) ? psNextId(base, ids) : base;
    ids.push(id);
    flows.push({ id, name: '', inputs: [], actions: psUpgradeBlocks(t.actions || []) });
    const { actions, ...rest } = t;
    return { ...rest, flow: id };
  });
  return { ...plugin, flows, pages: plugin.pages || [], triggers };
}

function psFlowTriggers(plugin, flow) {
  return (plugin.triggers || []).map((t, i) => ({ t, i })).filter(x => flow && x.t.flow === flow.id);
}

function psFlowTitle(flow, plugin, catalog) {
  if (!flow) return '';
  if (flow.name) return flow.name;
  const first = psFlowTriggers(plugin, flow)[0];
  return first ? psTriggerTitle(first.t, catalog) : 'New flow';
}

/** The page a flow shows on: its own when it exists, else the first. */
function psFlowPage(plugin, flow) {
  const pages = plugin.pages || [];
  if (pages.length === 0) return null;
  return pages.some(p => p.id === flow.page) ? flow.page : pages[0].id;
}

const PS_INPUT_TYPES = [
  { value: 'user', label: 'Member', sample: '@maya' },
  { value: 'channel', label: 'Channel', sample: '#general' },
  { value: 'role', label: 'Role', sample: '@Helpers' },
  { value: 'text', label: 'Text', sample: 'Some text' },
  { value: 'number', label: 'Number', sample: '5' },
  { value: 'boolean', label: 'Yes or no', sample: 'true' },
];

const PS_OPTION_TO_INPUT = { string: 'text', integer: 'number', number: 'number', boolean: 'boolean', user: 'user', channel: 'channel', role: 'role' };
const PS_INPUT_TO_OPTION = { text: 'string', number: 'number', boolean: 'boolean', user: 'user', channel: 'channel', role: 'role' };

const PS_TIME_SAMPLES = { '': 'December 18, 2026 9:00 PM', relative: 'in 2 hours', date: 'December 18, 2026', clock: '9:00 PM', unix: '1797616800' };

/** The parts of a time value: how far off, the day, the clock time and the raw number. */
function psTimeParts(token, label, group) {
  return [
    { token: `${token}.relative`, label: `${label} (how far off)`, group, meaning: 'Like "in 2 hours", counting down in Discord', sample: PS_TIME_SAMPLES.relative },
    { token: `${token}.date`, label: `${label} (day)`, group, meaning: 'The day only', sample: PS_TIME_SAMPLES.date },
    { token: `${token}.clock`, label: `${label} (clock)`, group, meaning: 'The time of day only', sample: PS_TIME_SAMPLES.clock },
    { token: `${token}.unix`, label: `${label} (number)`, group, meaning: 'Seconds since 1970, for working out times', sample: PS_TIME_SAMPLES.unix },
  ];
}

/** Triggers with no member who started them and no channel they happened in. */
const PS_NO_MEMBER = ['schedule', 'channelDeleted', 'botStarted'];
/** Member triggers, whose channel is the server's welcome channel. */
const PS_MEMBER_EVENTS = ['memberJoin', 'memberLeave', 'memberUpdate'];
const PS_ACTOR_LABELS = {
  memberJoin: 'The member who joined', memberLeave: 'The member who left', memberUpdate: 'The member who changed',
  timer: 'The member who planned it', button: 'The person who pressed it', reaction: 'The person who reacted', messageDeleted: 'Who wrote the message',
};

/** Where a trigger can take a flow input from, for the fill picker. */
function psFillSources(trigger) {
  const list = [];
  if (trigger.type === 'slashCommand') {
    for (const o of trigger.options || []) if (o.name) list.push({ key: `option:${o.name}`, source: { from: 'option', option: o.name }, label: `Option "${o.name}"`, kind: PS_OPTION_TO_INPUT[o.type] || 'text' });
  }
  if (trigger.type === 'form') {
    for (const f of trigger.fields || []) if (f.id) list.push({ key: `form:${f.id}`, source: { from: 'form', field: f.id }, label: `Answer "${f.label || f.id}"`, kind: 'text' });
  }
  if (trigger.type === 'button') list.push({ key: 'carried', source: { from: 'carried' }, label: 'The value the button carries', kind: 'any' });
  if (trigger.type === 'menu') list.push({ key: 'menu', source: { from: 'menu' }, label: 'The picked menu value', kind: 'text' });
  if (trigger.type === 'timer') list.push({ key: 'carried', source: { from: 'carried' }, label: 'The value the plan carries', kind: 'any' });
  if (trigger.type === 'contextMenu') list.push({ key: 'target', source: { from: 'target' }, label: trigger.target === 'user' ? 'The member right-clicked' : 'Who wrote the message right-clicked', kind: 'user' });
  if (!PS_NO_MEMBER.includes(trigger.type)) {
    const actor = PS_ACTOR_LABELS[trigger.type] || 'The person who started it';
    list.push({ key: 'actor', source: { from: 'actor' }, label: actor, kind: 'user' });
  }
  if (!PS_NO_MEMBER.includes(trigger.type) && !PS_MEMBER_EVENTS.includes(trigger.type)) list.push({ key: 'here', source: { from: 'here' }, label: trigger.type === 'timer' ? 'The channel it was planned in' : 'The channel it happened in', kind: 'channel' });
  list.push({ key: 'value', source: { from: 'value', value: '' }, label: 'A value I write', kind: 'any' });
  return list;
}

function psSourceKey(source) {
  if (!source) return '';
  if (source.from === 'option') return `option:${source.option}`;
  if (source.from === 'form') return `form:${source.field}`;
  return source.from;
}

/** The source a trigger uses for an input: its own, or a same-named option or form field. */
function psFillOf(trigger, input) {
  const own = (trigger.fill || {})[input.name];
  if (own) return { source: own, auto: false };
  if (trigger.type === 'slashCommand' && (trigger.options || []).some(o => o.name === input.name)) return { source: { from: 'option', option: input.name }, auto: true };
  if (trigger.type === 'form' && (trigger.fields || []).some(f => f.id === input.name)) return { source: { from: 'form', field: input.name }, auto: true };
  return { source: null, auto: false };
}

function psFits(kind, type) {
  return kind === 'any' || kind === type || type === 'text';
}

/** Puts {input.x} where {option.x}, {form.x} or another trigger-only value was used. */
function psMakeInput(blocks, kind, name, inputName) {
  const re = new RegExp(`\\{${kind}\\.${name}(?=[.}])`, 'g');
  return JSON.parse(JSON.stringify(blocks).replace(re, `{input.${inputName}`));
}

function psIssuePlace(issuePath, plugin, catalog) {
  const t = psIssueTarget(issuePath);
  if (t && t.flow !== undefined) {
    const flow = (plugin.flows || [])[t.flow];
    if (!flow) return '';
    const where = flow.name ? `Flow "${flow.name}"` : psFlowTitle(flow, plugin, catalog);
    if (t.path.length === 0) return where;
    const block = psGetBlock(flow.actions || [], t.path);
    const entry = block && catalog.blocks.find(b => b.type === block.type);
    return `${where}, ${entry ? entry.label : 'a block'}`;
  }
  if (/^pages/.test(issuePath || '')) return 'Pages';
  if (!t) {
    if (/^variables/.test(issuePath)) return 'Saved values';
    if (/^collections/.test(issuePath)) return 'Saved lists';
    const sm = /^settings\[(\d+)\]/.exec(issuePath);
    if (sm) {
      const d = (plugin.settings || [])[Number(sm[1])];
      return d ? `Setting "${d.label || d.id}"` : 'Server settings';
    }
    if (/^settings/.test(issuePath)) return 'Server settings';
    const pm = /^panels\[(\d+)\]/.exec(issuePath);
    if (pm) {
      const panel = (plugin.panels || [])[Number(pm[1])];
      return panel ? `Panel "${panel.name || panel.id}"` : 'A panel';
    }
    if (/^panels/.test(issuePath)) return 'Panels';
    if (/^(id|name|description)/.test(issuePath)) return 'Plugin details';
    return '';
  }
  const trigger = plugin.triggers[t.trigger];
  if (!trigger) return '';
  const where = psTriggerTitle(trigger, catalog);
  if (t.fill) return `${where}, what it passes in`;
  if (t.path.length === 0) return where;
  const block = psGetBlock(trigger.actions || [], t.path);
  const entry = block && catalog.blocks.find(b => b.type === block.type);
  return `${where}, ${entry ? entry.label : 'a block'}`;
}

/** The panel a flow's panel triggers belong to, or '' when no panel trigger starts it. */
function psFlowPanel(plugin, flow) {
  if (!flow) return '';
  const t = (plugin.triggers || []).find(x => x.flow === flow.id && (x.type === 'panelOpened' || x.type === 'panelButton') && x.panelId);
  return t ? t.panelId : '';
}

/** Whether pressing button `id` starts something: a panel button trigger on a panel page, a button trigger elsewhere. */
function psHasButtonTrigger(ctx, id) {
  if (ctx.panelId) return ctx.plugin.triggers.some(t => t.type === 'panelButton' && t.panelId === ctx.panelId && t.buttonId === id);
  return ctx.plugin.triggers.some(t => t.type === 'button' && t.buttonId === id);
}

/** Every panel id in a plugin's triggers and Open a panel blocks renamed from `from` to `to`. */
function psRenamePanel(plugin, from, to) {
  const walk = blocks => (blocks || []).map(b => {
    let n = b.type === 'openPanel' && b.panelId === from ? { ...b, panelId: to } : b;
    if (n.then) n = { ...n, then: walk(n.then) };
    if (n.else) n = { ...n, else: walk(n.else) };
    return n;
  });
  return {
    ...plugin,
    panels: (plugin.panels || []).map(x => (x.id === from ? { ...x, id: to } : x)),
    triggers: (plugin.triggers || []).map(t => ({ ...(t.panelId === from ? { ...t, panelId: to } : t), actions: walk(t.actions) })),
    flows: (plugin.flows || []).map(f => ({ ...f, actions: walk(f.actions) })),
  };
}

// ---- Server settings

const PS_SETTING_TYPES = [
  { value: 'text', label: 'Text', sample: 'Welcome!' },
  { value: 'texts', label: 'Texts, one picked at random', sample: 'Nice roll!' },
  { value: 'number', label: 'Number', sample: '5' },
  { value: 'toggle', label: 'On or off', sample: 'yes' },
  { value: 'color', label: 'Colour', sample: '#5865F2' },
  { value: 'choice', label: 'One of a few choices', sample: 'normal' },
  { value: 'role', label: 'A role', sample: '@Booster' },
  { value: 'roles', label: 'A list of roles', sample: '@Mods @Helpers' },
  { value: 'channel', label: 'A channel', sample: '#general' },
  { value: 'channels', label: 'A list of channels', sample: '#general #events' },
];

/** What a setting shows in previews: its default where it has one. */
function psSettingSample(def) {
  const type = PS_SETTING_TYPES.find(t => t.value === def.type) || PS_SETTING_TYPES[0];
  const d = def.default;
  if (def.type === 'texts' && typeof d === 'string' && d.trim()) return d.split('\n').map(x => x.trim()).filter(Boolean)[0] || type.sample;
  if (def.type === 'toggle') return d === true ? 'yes' : d === false ? 'no' : type.sample;
  if (def.type === 'choice') return d || ((def.options || [])[0] || {}).value || type.sample;
  if (['text', 'number', 'color'].includes(def.type) && d !== undefined && d !== '') return String(d);
  return type.sample;
}

function psSettingId(label, taken) {
  const base = String(label || 'setting').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16).replace(/-+$/, '') || 'setting';
  if (!taken.includes(base)) return base;
  for (let n = 2; n < 100; n++) {
    const id = `${base.slice(0, 13).replace(/-+$/, '')}-${n}`;
    if (!taken.includes(id)) return id;
  }
  return base;
}

/** Renames a setting and every {setting.x} and role-list choice that names it. */
function psRenameSetting(plugin, from, to) {
  if (!from || !to || from === to) return plugin;
  const re = new RegExp(`\\{setting\\.${from.replace(/[-]/g, '\\-')}(\\.count)?\\}`, 'g');
  const fix = x => JSON.parse(JSON.stringify(x).replace(re, (_, c) => `{setting.${to}${c || ''}}`));
  return {
    ...plugin,
    settings: (plugin.settings || []).map(d => (d.id === from ? { ...d, id: to } : d)),
    triggers: fix(plugin.triggers || []).map(t => (t.access && t.access.rolesSetting === from ? { ...t, access: { ...t.access, rolesSetting: to } } : t)),
    flows: fix(plugin.flows || []),
  };
}

/** Shown colour for a preview: a hex colour, or a colour setting's default. */
function psShownColor(value, tokens, fallback) {
  if (/^#[0-9a-f]{6}$/i.test(value || '')) return value;
  const m = /^\{(setting\.[a-z0-9-]+)\}$/.exec(value || '');
  const t = m && (tokens || []).find(x => x.token === m[1]);
  return t && /^#[0-9a-f]{6}$/i.test(t.sample || '') ? t.sample : fallback;
}

// ---- Placeholders

const PS_MENTION_SAMPLES = { user: ['@maya', 'Maya', '123456789012345678'], role: ['@Helpers', 'Helpers', '234567890123456789'], channel: ['#general', 'general', '345678901234567890'] };

/** The values one form field gives, by the kind of field. */
function psFormTokens(f) {
  const kind = f.kind || 'text';
  const name = f.label || f.id;
  const g = 'Form answers';
  const key = `form.${f.id}`;
  if (kind === 'text') return [{ token: key, label: name, group: g, meaning: `What they wrote in "${name}"`, sample: f.placeholder || 'Their answer' }];
  if (kind === 'tick') return [{ token: key, label: name, group: g, meaning: `yes when they ticked "${name}", no when not`, sample: 'yes' }];
  const count = { token: `${key}.count`, label: `${name} (how many)`, group: g, meaning: 'How many they picked', sample: '1' };
  if (['choice', 'radio', 'checkboxes'].includes(kind)) {
    const first = (f.choices || [])[0];
    const fromList = f.fromList && f.fromList.collection;
    return [
      { token: key, label: name, group: g, meaning: kind === 'checkboxes' ? 'The values they ticked, separated by commas' : 'The value they picked', sample: first ? (first.value || first.label) : fromList ? '1' : 'their pick' },
      { token: `${key}.label`, label: `${name} (label)`, group: g, meaning: 'The label of what they picked', sample: first ? first.label : fromList ? 'A record' : 'Their pick' },
      count,
    ];
  }
  const [mention, shown, id] = PS_MENTION_SAMPLES[kind] || PS_MENTION_SAMPLES.user;
  return [
    { token: key, label: name, group: g, meaning: 'Mentions what they picked', sample: mention, mention: true },
    { token: `${key}.name`, label: `${name} (name)`, group: g, meaning: 'The names, without a mention', sample: shown },
    { token: `${key}.id`, label: `${name} (ID)`, group: g, meaning: 'The Discord IDs, separated by commas', sample: id },
    count,
  ];
}

/** Every value the Insert menu offers for this trigger. */
function psTokens(catalog, plugin, trigger, blocks) {
  const list = (catalog.placeholders || [])
    .filter(p => !p.triggers || (trigger && p.triggers.includes(trigger.type)))
    .filter(p => !(trigger && trigger.type === 'contextMenu' && trigger.target === 'user' && p.token.startsWith('message.')))
    .map(p => ({ ...p }));
  if (trigger && trigger.type === 'form') {
    for (const f of trigger.fields || []) {
      if (f.id) list.push(...psFormTokens(f));
    }
  }
  if (trigger && trigger.type === 'slashCommand') {
    for (const o of trigger.options || []) {
      if (!o.name) continue;
      const type = PS_OPTION_TYPES.find(t => t.value === o.type) || PS_OPTION_TYPES[0];
      const ref = ['user', 'channel', 'role'].includes(o.type);
      list.push({ token: `option.${o.name}`, label: o.name, group: 'Command options', meaning: `What the user filled in for "${o.name}"`, sample: type.sample, mention: ref });
      if (ref) {
        list.push({ token: `option.${o.name}.name`, label: `${o.name} (name)`, group: 'Command options', meaning: 'Its name, without a mention', sample: type.sample.replace(/^[@#]/, '') });
        list.push({ token: `option.${o.name}.id`, label: `${o.name} (ID)`, group: 'Command options', meaning: 'Its Discord ID', sample: '456789012345678901' });
      }
    }
  }
  const seenFields = new Set();
  for (const c of plugin.collections || []) {
    for (const f of c.fields || []) {
      if (!f.name || seenFields.has(f.name)) continue;
      seenFields.add(f.name);
      const sample = f.type === 'number' ? '5' : f.type === 'user' ? '@maya' : f.type === 'time' ? PS_TIME_SAMPLES[''] : 'Some text';
      list.push({ token: `record.${f.name}`, label: f.name, group: 'Saved lists', meaning: `The ${f.name} of the record found, added or changed just before`, sample, mention: f.type === 'user' });
      if (f.type === 'time') list.push(...psTimeParts(`record.${f.name}`, f.name, 'Saved lists'));
    }
  }
  for (const v of plugin.variables || []) {
    if (v.name) list.push({ token: `var.${v.name}`, label: v.name, group: 'Saved values', meaning: PS_SCOPE_LABELS[v.scope] || '', sample: String(v.default ?? '0') });
  }
  for (const d of plugin.settings || []) {
    if (!d.id) continue;
    const type = PS_SETTING_TYPES.find(t => t.value === d.type) || PS_SETTING_TYPES[0];
    list.push({ token: `setting.${d.id}`, label: d.label || d.id, group: 'Server settings', meaning: `${type.label}, set by each server`, sample: psSettingSample(d), mention: ['role', 'roles', 'channel', 'channels'].includes(d.type) });
    if (d.type === 'roles' || d.type === 'channels') list.push({ token: `setting.${d.id}.count`, label: `${d.label || d.id} (how many)`, group: 'Server settings', meaning: 'How many the server picked', sample: '2' });
  }
  const temps = new Map();
  const walk = blocks => (blocks || []).forEach(b => {
    if (['setTemp', 'randomChoice', 'countRecords', 'math', 'addText'].includes(b.type) && b.name && !temps.has(b.name)) {
      temps.set(b.name, b.type === 'randomChoice' ? ((b.choices || [])[0] || '') : b.type === 'countRecords' || b.type === 'math' ? '3' : (b.value || ''));
    }
    if (b.type === 'time' && b.name && !temps.has(b.name)) temps.set(b.name, b.op === 'between' ? 'between' : 'time');
    if (['reply', 'sendMessage', 'replyToMessage'].includes(b.type) && b.keepAs && !(b.type === 'reply' && b.ephemeral) && !temps.has(b.keepAs)) temps.set(b.keepAs, 'kept');
    if (b.type === 'if' || b.type === 'findRecords') { walk(b.then); walk(b.else); }
    if (b.type === 'repeat') walk(b.then);
    if (b.type === 'cooldown' || b.type === 'addRecord' || b.type === 'changeRecord') walk(b.else);
  });
  walk(blocks !== undefined ? blocks : trigger && trigger.actions);
  for (const [name, sample] of temps) {
    if (sample === 'between') {
      list.push({ token: `temp.${name}`, label: name, group: 'This run', meaning: 'How long, worked out earlier in this run', sample: '1 hour 30 minutes' });
      list.push({ token: `temp.${name}.seconds`, label: `${name} (seconds)`, group: 'This run', meaning: 'The same length in seconds, below zero when the second time is first', sample: '5400' });
    } else if (sample === 'kept') {
      list.push({ token: `temp.${name}`, label: `${name} (message)`, group: 'This run', meaning: 'A message sent earlier in this run, as a link', sample: 'https://discord.com/channels/1/2/3', kept: true });
      list.push({ token: `temp.${name}.id`, label: `${name} (message ID)`, group: 'This run', meaning: 'That message\'s own ID', sample: '123456789012345678' });
      list.push({ token: `temp.${name}.channel`, label: `${name} (its channel ID)`, group: 'This run', meaning: 'The ID of the channel it is in', sample: '234567890123456789' });
    } else if (sample === 'time') {
      list.push({ token: `temp.${name}`, label: name, group: 'This run', meaning: 'A time worked out earlier in this run', sample: PS_TIME_SAMPLES[''] });
      list.push(...psTimeParts(`temp.${name}`, name, 'This run'));
    } else list.push({ token: `temp.${name}`, label: name, group: 'This run', meaning: 'Set earlier in this run', sample });
  }
  return list;
}

/** Values a flow's blocks can use: its inputs, and what every trigger that starts it gives. */
function psFlowTokens(catalog, plugin, flow) {
  if (!flow) return psTokens(catalog, plugin, null, []);
  const starts = psFlowTriggers(plugin, flow).map(x => x.t);
  let list;
  if (starts.length === 0) list = psTokens(catalog, plugin, null, []);
  else {
    const each = starts.map(t => psTokens(catalog, plugin, t, []));
    list = each[0].filter(p => each.every(l => l.some(q => q.token === p.token)));
  }
  const inputs = [];
  for (const input of flow.inputs || []) {
    if (!input.name) continue;
    const type = PS_INPUT_TYPES.find(x => x.value === input.type) || PS_INPUT_TYPES[3];
    const label = input.label || input.name;
    const ref = ['user', 'channel', 'role'].includes(input.type);
    inputs.push({ token: `input.${input.name}`, label, group: 'Flow inputs', meaning: `${type.label}, filled by each trigger that starts this flow`, sample: type.sample, mention: ref });
    if (ref) {
      inputs.push({ token: `input.${input.name}.name`, label: `${label} (name)`, group: 'Flow inputs', meaning: 'Its name, without a mention', sample: type.sample.replace(/^[@#]/, '') });
      inputs.push({ token: `input.${input.name}.id`, label: `${label} (ID)`, group: 'Flow inputs', meaning: 'Its Discord ID', sample: '456789012345678901' });
    }
  }
  const temps = psTokens(catalog, { collections: [], variables: [] }, null, flow.actions || []).filter(p => /^temp\./.test(p.token));
  return [...inputs, ...list.filter(p => !/^temp\./.test(p.token)), ...temps];
}

function psTokenInfo(token, tokens) {
  const found = tokens.find(t => t.token === token);
  if (found) return found;
  const r = /^random:(-?\d+)-(-?\d+)$/.exec(token);
  if (r) return { token, label: `Random ${r[1]} to ${r[2]}`, meaning: 'A random whole number', sample: r[1] };
  return { token, label: token, meaning: 'This plugin has no value with this name', sample: `{${token}}`, unknown: true };
}

function psChipHtml(token, tokens) {
  const info = psTokenInfo(token, tokens);
  return `<span class="ps-chip${info.unknown ? ' unknown' : ''}" contenteditable="false" data-token="${psEsc(token)}" title="${psEsc(info.meaning || '')}">${psEsc(info.label)}</span>`;
}

function psSampleHtml(token, tokens) {
  const info = psTokenInfo(token, tokens);
  const s = info.sample ?? '';
  const mention = info.mention || ((token === 'user' || token === 'channel') && /^[@#]/.test(s));
  return mention ? `<span class="ps-mention">${psEsc(s)}</span>` : psEsc(s);
}

/** Text with each value swapped for its sample, for short previews such as a button label. */
function psSampleText(text, tokens) {
  return String(text || '').replace(new RegExp(PS_TOKEN_RE.source, 'g'), (_, t) => String(psTokenInfo(t, tokens).sample ?? '')).replace(/[*_~|`]/g, '');
}

// ---- Discord markdown <-> editor HTML

const PS_MARKS = [['**', 'b'], ['__', 'u'], ['~~', 's'], ['||', 'spoiler'], ['*', 'i']];
const PS_ESCAPABLE = '*_~|`\\';

/** Stars outside code spans and escapes, so a closing mark can be checked for balance. */
function psStars(t) {
  let n = 0;
  for (let k = 0; k < t.length; k++) {
    if (t[k] === '\\' && PS_ESCAPABLE.includes(t[k + 1] || '')) { k++; continue; }
    if (t[k] === '`') {
      const e = t.indexOf('`', k + 1);
      if (e > k + 1) { k = e; continue; }
    }
    if (t[k] === '*') n++;
  }
  return n;
}

/** Where a mark opened at `from` closes, skipping code spans, values and escapes. */
function psFindClose(s, from, mk) {
  let first = -1;
  let j = from;
  while (j < s.length) {
    const c = s[j];
    if (c === '\\' && PS_ESCAPABLE.includes(s[j + 1] || '')) { j += 2; continue; }
    if (c === '`') {
      const e = s.indexOf('`', j + 1);
      if (e > j + 1) { j = e + 1; continue; }
    }
    if (c === '{') {
      const m = /^\{([a-zA-Z0-9_.:-]+)\}/.exec(s.slice(j));
      if (m) { j += m[0].length; continue; }
    }
    if (s.startsWith(mk, j)) {
      if (mk === '*' && s[j + 1] === '*') { j += 2; continue; }
      if (j > from) {
        if (mk[0] !== '*') return j;
        if (first < 0) first = j;
        if (psStars(s.slice(from, j)) % 2 === 0) return j;
      }
    }
    j++;
  }
  return first;
}

/** Text typed in the visual editor stays text: characters Discord reads as formatting get a backslash. */
function psEscText(t) {
  let out = '';
  for (let k = 0; k < t.length; k++) {
    const c = t[k];
    const next = t[k + 1] || '';
    if (c === '*' || c === '`') out += '\\' + c;
    else if (c === '\\' && PS_ESCAPABLE.includes(next)) out += '\\\\';
    else if ((c === '_' || c === '~' || c === '|') && (next === c || t[k - 1] === c)) out += '\\' + c;
    else out += c;
  }
  return out;
}

/** Common emojis: the quick picks of the emoji field, and the :name: the preview can draw. */
const PS_EMOJIS = [
  ['tada', '\ud83c\udf89'], ['star', '\u2b50'], ['white_check_mark', '\u2705'], ['x', '\u274c'], ['heart', '\u2764\ufe0f'], ['fire', '\ud83d\udd25'], ['thumbsup', '\ud83d\udc4d'], ['thumbsdown', '\ud83d\udc4e'],
  ['wave', '\ud83d\udc4b'], ['eyes', '\ud83d\udc40'], ['bell', '\ud83d\udd14'], ['warning', '\u26a0\ufe0f'], ['gift', '\ud83c\udf81'], ['trophy', '\ud83c\udfc6'], ['crown', '\ud83d\udc51'], ['sparkles', '\u2728'],
  ['ticket', '\ud83c\udfab'], ['calendar', '\ud83d\udcc5'], ['clock', '\ud83d\udd52'], ['hourglass', '\u231b'], ['lock', '\ud83d\udd12'], ['key', '\ud83d\udd11'], ['gear', '\u2699\ufe0f'], ['pushpin', '\ud83d\udccc'],
  ['memo', '\ud83d\udcdd'], ['mag', '\ud83d\udd0d'], ['bulb', '\ud83d\udca1'], ['speech_balloon', '\ud83d\udcac'], ['game_die', '\ud83c\udfb2'], ['cookie', '\ud83c\udf6a'], ['rocket', '\ud83d\ude80'], ['moneybag', '\ud83d\udcb0'],
  ['red_circle', '\ud83d\udd34'], ['green_circle', '\ud83d\udfe2'], ['blue_circle', '\ud83d\udd35'], ['yellow_circle', '\ud83d\udfe1'], ['arrow_left', '\u2b05\ufe0f'], ['arrow_right', '\u27a1\ufe0f'], ['one', '1\ufe0f\u20e3'], ['two', '2\ufe0f\u20e3'],
];
const PS_EMOJI_BY_NAME = Object.fromEntries(PS_EMOJIS);

/** An emoji as the preview draws it: a server emoji's picture, a known :name:, or the text as typed. */
function psEmojiHtml(raw) {
  const t = String(raw || '').trim();
  const custom = /^<(a?):(\w+):(\d{17,20})>$/.exec(t);
  if (custom) return `<img class="ps-cemoji" alt=":${psEsc(custom[2])}:" src="https://cdn.discordapp.com/emojis/${custom[3]}.${custom[1] ? 'gif' : 'png'}" />`;
  const named = /^:?([a-z0-9_+-]+):?$/i.exec(t);
  if (named && PS_EMOJI_BY_NAME[named[1].toLowerCase()]) return PS_EMOJI_BY_NAME[named[1].toLowerCase()];
  return psEsc(t);
}

const PS_TIME_STYLES = {
  t: { hour: 'numeric', minute: '2-digit' },
  T: { hour: 'numeric', minute: '2-digit', second: '2-digit' },
  d: { year: 'numeric', month: '2-digit', day: '2-digit' },
  D: { year: 'numeric', month: 'long', day: 'numeric' },
  f: { year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  F: { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' },
};

/** Discord's time markup, <t:N:f>, as a reader would see it. */
function psTimeText(seconds, style) {
  const at = new Date(seconds * 1000);
  if (isNaN(at.getTime())) return '';
  if (style === 'R') {
    const diff = Math.round(seconds - Date.now() / 1000);
    const steps = [[60, 'second'], [3600, 'minute'], [86400, 'hour'], [2592000, 'day'], [31536000, 'month'], [Infinity, 'year']];
    const sizes = { second: 1, minute: 60, hour: 3600, day: 86400, month: 2592000, year: 31536000 };
    const [, unit] = steps.find(([limit]) => Math.abs(diff) < limit);
    const n = Math.round(diff / sizes[unit]);
    try { return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(n, unit); } catch (e) { return `${n} ${unit}s`; }
  }
  try { return at.toLocaleString(undefined, PS_TIME_STYLES[style] || PS_TIME_STYLES.f); } catch (e) { return at.toISOString(); }
}

function psInlineHtml(s, renderToken, preview) {
  let out = '';
  let i = 0;
  outer:
  while (i < s.length) {
    if (s[i] === '\\' && PS_ESCAPABLE.includes(s[i + 1] || '')) {
      out += psEsc(s[i + 1]);
      i += 2;
      continue;
    }
    if (s[i] === '`') {
      const j = s.indexOf('`', i + 1);
      if (j > i + 1) {
        out += `<code>${psEsc(s.slice(i + 1, j))}</code>`;
        i = j + 1;
        continue;
      }
    }
    if (preview && s[i] === '<') {
      const time = /^<t:(-?\d{1,12})(?::([tTdDfFR]))?>/.exec(s.slice(i));
      if (time) {
        out += `<span class="ps-time" title="Shown in each reader's own time zone">${psEsc(psTimeText(Number(time[1]), time[2] || 'f'))}</span>`;
        i += time[0].length;
        continue;
      }
      const custom = /^<a?:\w+:\d{17,20}>/.exec(s.slice(i));
      if (custom) {
        out += psEmojiHtml(custom[0]);
        i += custom[0].length;
        continue;
      }
    }
    if (preview && s[i] === ':') {
      const named = /^:([a-z0-9_+-]+):/i.exec(s.slice(i));
      if (named && PS_EMOJI_BY_NAME[named[1].toLowerCase()]) {
        out += PS_EMOJI_BY_NAME[named[1].toLowerCase()];
        i += named[0].length;
        continue;
      }
    }
    if (s[i] === '{') {
      const m = /^\{([a-zA-Z0-9_.:-]+)\}/.exec(s.slice(i));
      if (m) {
        out += renderToken(m[1]);
        i += m[0].length;
        continue;
      }
    }
    for (const [mk, tag] of PS_MARKS) {
      if (!s.startsWith(mk, i)) continue;
      const j = psFindClose(s, i + mk.length, mk);
      if (j > i + mk.length) {
        const inner = psInlineHtml(s.slice(i + mk.length, j), renderToken, preview);
        out += tag === 'spoiler' ? `<span class="ps-spoiler">${inner}</span>` : `<${tag}>${inner}</${tag}>`;
        i = j + mk.length;
        continue outer;
      }
    }
    out += psEsc(s[i]);
    i++;
  }
  return out;
}

/** preview: draw time markup and emojis as a reader sees them; the editor keeps them as typed. */
function psMdToHtml(md, renderToken, multiline, preview) {
  const text = String(md || '');
  if (!multiline) return psInlineHtml(text.replace(/\n/g, ' '), renderToken, preview);
  if (text === '') return '';
  const lines = text.split('\n');
  let html = '';
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    if (/^> /.test(line) || line === '>') {
      const quoted = [];
      while (k < lines.length && (/^> /.test(lines[k]) || lines[k] === '>')) quoted.push(lines[k++].replace(/^> ?/, ''));
      k--;
      html += `<blockquote>${quoted.map(q => `<div>${psInlineHtml(q, renderToken, preview) || '<br>'}</div>`).join('')}</blockquote>`;
      continue;
    }
    if (/^- /.test(line)) {
      const items = [];
      while (k < lines.length && /^- /.test(lines[k])) items.push(lines[k++].slice(2));
      k--;
      html += `<ul>${items.map(it => `<li>${psInlineHtml(it, renderToken, preview) || '<br>'}</li>`).join('')}</ul>`;
      continue;
    }
    const h = /^(#{1,3}) (.*)$/.exec(line);
    if (h) {
      html += `<h${h[1].length}>${psInlineHtml(h[2], renderToken, preview) || '<br>'}</h${h[1].length}>`;
      continue;
    }
    html += `<div>${psInlineHtml(line, renderToken, preview) || '<br>'}</div>`;
  }
  return html;
}

const PS_BLOCK_TAGS = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'PRE']);

const PS_FMT_SEL = 'code, b, strong, i, em, u, s, strike, del, span.ps-spoiler';

function psKind(n) {
  if (!n || n.nodeType !== 1 || (n.dataset && n.dataset.token)) return null;
  const t = n.nodeName;
  if (t === 'CODE') return 'code';
  if (t === 'B' || t === 'STRONG') return 'b';
  if (t === 'I' || t === 'EM') return 'i';
  if (t === 'U') return 'u';
  if (t === 'S' || t === 'STRIKE' || t === 'DEL') return 's';
  if (t === 'SPAN' && n.classList.contains('ps-spoiler')) return 'spoiler';
  return null;
}

function psIsChip(n) {
  return !!n && n.nodeType === 1 && !!(n.dataset && n.dataset.token);
}

function psUnwrap(el) {
  const parent = el.parentNode;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  el.remove();
}

function psStyledSpan(el) {
  if (el.nodeName !== 'SPAN' && el.nodeName !== 'FONT') return null;
  if (psIsChip(el) || el.classList.contains('ps-spoiler') || el.classList.contains('ps-mark')) return null;
  const st = el.style || {};
  const deco = (st.textDecoration || '') + ' ' + (st.textDecorationLine || '');
  const kinds = [];
  if (st.fontWeight === 'bold' || Number(st.fontWeight) >= 600) kinds.push('b');
  if (st.fontStyle === 'italic') kinds.push('i');
  if (deco.includes('underline')) kinds.push('u');
  if (deco.includes('line-through')) kinds.push('s');
  return kinds;
}

function psFmtBlank(el) {
  return !el.textContent.replace(/\u200b/g, '') && !el.querySelector('.ps-chip, .ps-mark, br');
}

function psWsOnly(el) {
  return psKind(el) !== 'code' && !el.textContent.replace(/[\s\u200b\u00a0]/g, '') && !el.querySelector('.ps-chip, .ps-mark, br');
}

function psSameNext(el) {
  let n = el.nextSibling;
  while (n && n.nodeType === 3 && n.nodeValue === '') n = n.nextSibling;
  return n && psKind(n) === psKind(el) ? n : null;
}

/** True when code holds anything but text and values, a format sits inside itself, or two of a kind touch. */
function psNeedsCanon(root) {
  for (const el of root.querySelectorAll(PS_FMT_SEL)) {
    if (el.closest('.ps-chip')) continue;
    const k = psKind(el);
    if (k === 'code' && [...el.querySelectorAll('*')].some(c => !psIsChip(c) && !c.closest('.ps-chip') && c.nodeName !== 'BR')) return true;
    for (let a = el.parentNode; a && a !== root; a = a.parentNode) if (psKind(a) === k) return true;
    if (psSameNext(el)) return true;
    if (psFmtBlank(el) || psWsOnly(el)) return true;
  }
  for (const el of root.querySelectorAll('span, font')) {
    const kinds = psStyledSpan(el);
    if (kinds && kinds.length && !el.closest('.ps-chip')) return true;
  }
  return false;
}

/**
 * Puts formatting into the one shape markdown can say: code holds only text and values,
 * nothing sits inside its own kind, empty boxes go, and touching boxes of a kind join.
 */
function psCanon(root) {
  const doc = root.ownerDocument;
  for (const el of [...root.querySelectorAll('span, font')]) {
    const kinds = psStyledSpan(el);
    if (!kinds || el.closest('.ps-chip')) continue;
    let inner = el;
    if (kinds.length) {
      const tags = { b: 'b', i: 'i', u: 'u', s: 's' };
      let top = null;
      for (const k of kinds) {
        const n = doc.createElement(tags[k]);
        if (!top) top = n; else inner.appendChild(n);
        inner = n;
      }
      while (el.firstChild) inner.appendChild(el.firstChild);
      el.parentNode.insertBefore(top, el);
      el.remove();
    } else psUnwrap(el);
  }
  const wrapLeaves = el => {
    let run = [];
    const flush = () => {
      if (!run.length) return;
      const code = doc.createElement('code');
      run[0].parentNode.insertBefore(code, run[0]);
      for (const n of run) code.appendChild(n);
      run = [];
    };
    for (const c of [...el.childNodes]) {
      if (c.nodeType === 3 || psIsChip(c)) run.push(c);
      else {
        flush();
        if (c.nodeType === 1 && c.nodeName !== 'BR') wrapLeaves(c);
      }
    }
    flush();
  };
  for (const code of [...root.querySelectorAll('code')]) {
    if (!code.isConnected && !root.contains(code)) continue;
    if (code.closest('.ps-chip')) continue;
    const mixed = [...code.querySelectorAll('*')].some(c => !psIsChip(c) && !c.closest('.ps-chip') && c.nodeName !== 'BR');
    if (!mixed) continue;
    for (const inner of [...code.querySelectorAll('code')]) psUnwrap(inner);
    wrapLeaves(code);
    psUnwrap(code);
  }
  for (const el of [...root.querySelectorAll(PS_FMT_SEL)]) {
    if (el.closest('.ps-chip') || !root.contains(el)) continue;
    const k = psKind(el);
    let nested = false;
    for (let a = el.parentNode; a && a !== root; a = a.parentNode) if (psKind(a) === k) { nested = true; break; }
    if (nested) psUnwrap(el);
  }
  for (const el of [...root.querySelectorAll(PS_FMT_SEL)]) {
    if (el.closest('.ps-chip') || !root.contains(el)) continue;
    if (psFmtBlank(el)) el.remove();
    else if (psWsOnly(el)) psUnwrap(el);
  }
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const el of [...root.querySelectorAll(PS_FMT_SEL)]) {
      if (!root.contains(el) || el.closest('.ps-chip')) continue;
      let next;
      while ((next = psSameNext(el))) {
        let gap = el.nextSibling;
        while (gap !== next) { const g = gap; gap = gap.nextSibling; g.remove(); }
        while (next.firstChild) el.appendChild(next.firstChild);
        next.remove();
        changed = true;
      }
    }
    if (!changed) break;
  }
  root.normalize();
}

/**
 * Editor HTML to Discord markdown. With `plain` it gives the visible text only, one character
 * per value, which the editor uses to keep the caret in place when it redraws.
 */
function psHtmlToMd(root, multiline, plain) {
  if (!plain) {
    const copy = root.cloneNode(true);
    psCanon(copy);
    root = copy;
  }
  function wrap(mark, inner) {
    if (plain || !inner.trim()) return inner;
    const lead = inner.match(/^\s*/)[0];
    const trail = inner.match(/\s*$/)[0];
    return lead + mark + inner.trim() + mark + trail;
  }
  function inline(el) {
    let s = '';
    for (const c of el.childNodes) s += serialize(c);
    return s;
  }
  function onlyBreak(el) {
    return el.childNodes.length === 0 || (el.childNodes.length === 1 && el.firstChild.nodeName === 'BR');
  }
  function children(el) {
    let out = '';
    for (const c of el.childNodes) {
      const isBlock = c.nodeType === 1 && PS_BLOCK_TAGS.has(c.nodeName);
      const piece = serialize(c);
      if (isBlock) {
        if (out && !out.endsWith('\n')) out += '\n';
        out += piece + '\n';
      } else out += piece;
    }
    return out;
  }
  function serialize(node) {
    if (node.nodeType === 3) {
      const t = node.nodeValue.replace(/\u200b/g, '').replace(/\u00a0/g, ' ');
      return plain ? t : psEscText(t);
    }
    if (node.nodeType !== 1) return '';
    const el = node;
    if (el.dataset && el.dataset.token) return plain ? '\u0001' : `{${el.dataset.token}}`;
    const tag = el.nodeName;
    if (tag === 'BR') return '\n';
    if (tag === 'B' || tag === 'STRONG') return wrap('**', inline(el));
    if (tag === 'I' || tag === 'EM') return wrap('*', inline(el));
    if (tag === 'U') return wrap('__', inline(el));
    if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') return wrap('~~', inline(el));
    if (tag === 'CODE') {
      let s = '';
      const walk = n => {
        for (const c of n.childNodes) {
          if (c.nodeType === 3) s += c.nodeValue;
          else if (c.nodeType === 1 && c.dataset && c.dataset.token) s += plain ? '\u0001' : `{${c.dataset.token}}`;
          else if (c.nodeName === 'BR') s += ' ';
          else if (c.nodeType === 1) walk(c);
        }
      };
      walk(el);
      s = s.replace(/\u200b/g, '').replace(/\u00a0/g, ' ');
      return s && !plain ? '`' + s + '`' : s;
    }
    if (tag === 'SPAN' && el.classList.contains('ps-spoiler')) return wrap('||', inline(el));
    if (tag === 'SPAN' || tag === 'FONT' || tag === 'A') {
      let s = inline(el);
      const st = el.style || {};
      if (st.fontWeight === 'bold' || Number(st.fontWeight) >= 600) s = wrap('**', s);
      if (st.fontStyle === 'italic') s = wrap('*', s);
      const deco = (st.textDecoration || '') + ' ' + (st.textDecorationLine || '');
      if (deco.includes('underline')) s = wrap('__', s);
      if (deco.includes('line-through')) s = wrap('~~', s);
      return s;
    }
    if (!multiline) return inline(el).replace(/\n/g, ' ');
    if (/^H[1-4]$/.test(tag)) return plain ? inline(el).replace(/\n/g, ' ') : '#'.repeat(Math.min(3, Number(tag[1]))) + ' ' + inline(el).replace(/\n/g, ' ').trim();
    if (tag === 'BLOCKQUOTE') {
      const inner = children(el).replace(/\n$/, '');
      return plain ? inner : inner.split('\n').map(l => '> ' + l).join('\n');
    }
    if (tag === 'UL' || tag === 'OL') {
      return [...el.children].map((li, n) => plain ? inline(li).replace(/\n/g, ' ') : (tag === 'OL' ? `${n + 1}. ` : '- ') + inline(li).replace(/\n/g, ' ').trim()).join('\n');
    }
    if (PS_BLOCK_TAGS.has(tag)) return onlyBreak(el) ? '' : children(el).replace(/\n$/, '');
    return inline(el);
  }
  const md = children(root);
  return multiline ? md.replace(/\n$/, '') : md.replace(/\n/g, ' ');
}

/** A name the user picked (a plugin, an intent, a trigger) shown as a value, not as prose. */
function PsVal({ children }) {
  return <code className="ps-val">{children}</code>;
}

/** Text with "quoted" names, drawn with the quoted parts as values. */
function PsQuoted({ text }) {
  const s = String(text ?? '');
  const parts = [];
  const re = /"([^"\n]{1,80})"/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) parts.push(s.slice(last, m.index));
    parts.push(<PsVal key={m.index}>{m[1]}</PsVal>);
    last = m.index + m[0].length;
  }
  if (last < s.length) parts.push(s.slice(last));
  return <>{parts}</>;
}

/** One line for the canvas: markdown marks dropped, values as chips. */
function PsInlineValues({ text, tokens }) {
  const plain = String(text || '').replace(/\*\*|__|~~|\|\||`/g, '').replace(/^#{1,3} |^> |^- /gm, '').split('\n').find(l => l.trim()) || '';
  const parts = [];
  let last = 0;
  let m;
  const re = new RegExp(PS_TOKEN_RE.source, 'g');
  while ((m = re.exec(plain))) {
    if (m.index > last) parts.push(plain.slice(last, m.index));
    const info = psTokenInfo(m[1], tokens);
    parts.push(<span key={m.index} className={`ps-chip${info.unknown ? ' unknown' : ''}`}>{info.label}</span>);
    last = m.index + m[0].length;
  }
  if (last < plain.length) parts.push(plain.slice(last));
  return <>{parts}</>;
}

// ---- Insert menu

function psUseOutsideClose(open, setOpen, ...refs) {
  useEffect(() => {
    if (!open) return undefined;
    const onDown = e => { if (!refs.some(r => r.current && r.current.contains(e.target))) setOpen(false); };
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
}

/** A menu drawn on top of the page, next to its button, so no pane can clip or cover it. */
function PsPopover({ anchor, open, align = 'left', width = 300, menuRef, children }) {
  const [pos, setPos] = useState(null);
  useLayoutEffect(() => {
    if (!open) { setPos(null); return undefined; }
    const place = () => {
      const a = anchor.current;
      if (!a) return;
      const r = a.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const w = Math.min(width, vw - 16);
      let left = align === 'right' ? r.right - w : align === 'center' ? r.left + r.width / 2 - w / 2 : r.left;
      left = Math.max(8, Math.min(left, vw - w - 8));
      const below = vh - r.bottom - 12;
      const above = r.top - 12;
      const up = below < 240 && above > below;
      setPos({ left, width: w, maxHeight: Math.max(160, Math.min(380, up ? above : below)), top: up ? undefined : r.bottom + 4, bottom: up ? vh - r.top + 4 : undefined });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [open]);
  if (!open) return null;
  return ReactDOM.createPortal(
    <div ref={menuRef} className="ps-menu" role="menu" style={{ ...(pos || { left: 0, top: 0, width }), visibility: pos ? 'visible' : 'hidden' }} onClick={e => e.stopPropagation()}>
      {children}
    </div>,
    document.body,
  );
}

function PsInsertMenu({ tokens, onPick, label = 'Insert value' }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const btn = useRef(null);
  const menu = useRef(null);
  psUseOutsideClose(open, setOpen, btn, menu);
  const needle = q.trim().toLowerCase();
  const shown = tokens.filter(t => !needle || `${t.label} ${t.meaning} ${t.group}`.toLowerCase().includes(needle));
  const groups = [];
  for (const t of shown) {
    let g = groups.find(x => x.name === t.group);
    if (!g) groups.push((g = { name: t.group, items: [] }));
    g.items.push(t);
  }
  return (
    <>
      <button type="button" ref={btn} className="ps-insbtn" onMouseDown={e => e.preventDefault()} onClick={() => { setOpen(!open); setQ(''); }} title="Insert a value that changes each time, like the user's name" aria-haspopup="menu" aria-expanded={open}>
        <PsIcon name="insert" size={14} />{label}
      </button>
      <PsPopover anchor={btn} open={open} align="right" menuRef={menu}>
        <input type="search" autoFocus placeholder="Search values" value={q} onChange={e => setQ(e.target.value)} />
        {groups.length === 0 && <div className="ps-mg">Nothing matches.</div>}
        {groups.map(g => (
          <div key={g.name}>
            <div className="ps-mg">{g.name}</div>
            {g.items.map((t, i) => (
              <button type="button" key={`${t.token}:${i}`} className="ps-mi" role="menuitem" onMouseDown={e => e.preventDefault()} onClick={() => { setOpen(false); onPick(t.token); }}>
                <span>{t.label}<small>{t.meaning}{t.sample ? ` (e.g. ${t.sample})` : ''}</small></span>
              </button>
            ))}
          </div>
        ))}
      </PsPopover>
    </>
  );
}

// ---- Rich text: what you see is what Discord shows; the plugin keeps Discord markdown.

if (typeof document !== 'undefined') {
  try { document.execCommand('styleWithCSS', false, false); } catch (e) { /* older browsers */ }
}

function PsRichText({ value, onChange, tokens, multiline = true, placeholder }) {
  const [mode, setMode] = useState('visual');
  const [active, setActive] = useState({});
  const ref = useRef(null);
  const lastMd = useRef(null);
  const savedRange = useRef(null);
  const tokenKey = tokens.map(t => t.token + ':' + t.label).join('|');
  const md = String(value ?? '');

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (lastMd.current === md && el.dataset.tokens === tokenKey) return;
    el.innerHTML = psMdToHtml(md, t => psChipHtml(t, tokens), multiline);
    el.dataset.tokens = tokenKey;
    lastMd.current = md;
  }, [md, tokenKey, mode]);

  function emit() {
    const el = ref.current;
    if (!el) return;
    const next = psHtmlToMd(el, multiline);
    lastMd.current = next;
    if (next !== md) onChange(next);
  }

  /** How many visible characters come before a point, with each value as one. */
  function posOf(node, offset) {
    const r = document.createRange();
    r.setStart(ref.current, 0);
    r.setEnd(node, offset);
    return psHtmlToMd(r.cloneContents(), multiline, true).length;
  }

  function caretPoints() {
    const pts = [];
    const walk = n => {
      if (n.nodeType === 3) {
        for (let k = 0; k <= n.nodeValue.length; k++) pts.push([n, k]);
        return;
      }
      const kids = n.childNodes;
      for (let k = 0; k <= kids.length; k++) {
        pts.push([n, k]);
        if (k < kids.length && !psIsChip(kids[k]) && kids[k].nodeName !== 'BR') walk(kids[k]);
      }
    };
    walk(ref.current);
    return pts;
  }

  /** The point at a visible position: the first one there, or the last one there. */
  function pointAt(pos, which) {
    const pts = caretPoints();
    let lo = 0;
    let hi = pts.length - 1;
    if (which === 'first') {
      let ans = pts.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (posOf(pts[mid][0], pts[mid][1]) >= pos) { ans = mid; hi = mid - 1; } else lo = mid + 1;
      }
      return pts[ans];
    }
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (posOf(pts[mid][0], pts[mid][1]) <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return pts[ans];
  }

  /** Redraws the editor from its own markdown, so Visual always shows what Markdown says. */
  function resync() {
    const root = ref.current;
    if (!root) return;
    const sel = window.getSelection();
    let saved = null;
    if (sel && sel.rangeCount && root.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      const r = sel.getRangeAt(0);
      saved = { s: posOf(r.startContainer, r.startOffset), e: posOf(r.endContainer, r.endOffset), c: r.collapsed };
    }
    const next = psHtmlToMd(root, multiline);
    root.innerHTML = psMdToHtml(next, t => psChipHtml(t, tokens), multiline);
    if (saved) {
      const r = document.createRange();
      const a = pointAt(saved.s, saved.c ? 'first' : 'last');
      r.setStart(a[0], a[1]);
      if (saved.c) r.collapse(true);
      else {
        const b = pointAt(saved.e, 'first');
        r.setEnd(b[0], b[1]);
        if (r.collapsed) r.setStart(b[0], b[1]);
      }
      sel.removeAllRanges();
      sel.addRange(r);
      savedRange.current = r.cloneRange();
    }
    lastMd.current = next;
    if (next !== md) onChange(next);
  }

  function remember() {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && ref.current && ref.current.contains(sel.anchorNode)) {
      savedRange.current = sel.getRangeAt(0).cloneRange();
    }
    if (multiline) {
      const st = {};
      for (const c of ['bold', 'italic', 'underline', 'strikeThrough']) {
        try { st[c] = document.queryCommandState(c); } catch (e) { st[c] = false; }
      }
      const node = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
      const inside = node && ref.current && ref.current.contains(node.commonAncestorContainer);
      st.code = !!inside && (node.collapsed ? !!fmtAncestor(node.startContainer, 'code') : fmtCovers(node, 'code'));
      st.spoiler = !!inside && (node.collapsed ? !!fmtAncestor(node.startContainer, 'spoiler') : fmtCovers(node, 'spoiler'));
      setActive(st);
    }
  }

  function focusAtSaved() {
    const el = ref.current;
    el.focus();
    const sel = window.getSelection();
    sel.removeAllRanges();
    if (savedRange.current && el.contains(savedRange.current.startContainer)) sel.addRange(savedRange.current);
    else {
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      sel.addRange(r);
    }
  }

  function insertToken(token) {
    if (mode === 'raw') {
      onChange(md + `{${token}}`);
      return;
    }
    focusAtSaved();
    document.execCommand('insertHTML', false, psChipHtml(token, tokens) + '​');
    emit();
    remember();
  }

  function exec(cmd, arg) {
    focusAtSaved();
    document.execCommand(cmd, false, arg);
    resync();
    remember();
  }

  const FMT = { code: ['CODE', ''], spoiler: ['SPAN', 'ps-spoiler'] };

  function fmtMatch(n, kind) {
    const [tag, cls] = FMT[kind];
    return !!n && n.nodeType === 1 && n.nodeName === tag && (!cls || n.classList.contains(cls));
  }

  function fmtAncestor(node, kind) {
    const root = ref.current;
    for (let n = node; n && n !== root; n = n.parentNode) if (fmtMatch(n, kind)) return n;
    return null;
  }

  function fmtCovers(range, kind) {
    const walk = document.createTreeWalker(ref.current, 4);
    let any = false;
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      if (!range.intersectsNode(t)) continue;
      if (t === range.startContainer && range.startOffset >= t.nodeValue.length) continue;
      if (t === range.endContainer && range.endOffset === 0) continue;
      if (!t.nodeValue.replace(/\u200b/g, '')) continue;
      if (t.parentNode && t.parentNode.closest && t.parentNode.closest('.ps-chip')) continue;
      any = true;
      if (!fmtAncestor(t, kind)) return false;
    }
    return any;
  }

  function isBlank(el) {
    return !el.textContent.replace(/\u200b/g, '') && !el.querySelector('.ps-chip, .ps-mark');
  }

  function unwrapEl(el) {
    const parent = el.parentNode;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    el.remove();
  }

  function liftOut(marker, kind) {
    let a;
    while ((a = fmtAncestor(marker, kind))) {
      const r = document.createRange();
      r.setStartAfter(marker);
      r.setEnd(a, a.childNodes.length);
      const tail = a.cloneNode(false);
      tail.appendChild(r.extractContents());
      a.parentNode.insertBefore(tail, a.nextSibling);
      a.parentNode.insertBefore(marker, tail);
      if (isBlank(a)) a.remove();
      if (isBlank(tail)) tail.remove();
    }
  }

  /** Code and spoiler work as switches: on for plain text, off when the selection already has it. */
  function toggleFmt(kind) {
    focusAtSaved();
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const root = ref.current;
    if (!root.contains(range.commonAncestorContainer)) return;
    if (range.collapsed) {
      const a = fmtAncestor(range.startContainer, kind);
      if (!a) return;
      range.selectNodeContents(a);
    }
    const on = fmtCovers(range, kind);
    if (!on) {
      const txt = psHtmlToMd(range.cloneContents(), multiline, true);
      const lead = txt.length - txt.replace(/^\s+/, '').length;
      if (lead >= txt.length) return;
      const trail = txt.length - txt.replace(/\s+$/, '').length;
      if (lead || trail) {
        const from = posOf(range.startContainer, range.startOffset) + lead;
        const to = posOf(range.endContainer, range.endOffset) - trail;
        const a = pointAt(from, 'last');
        const b = pointAt(to, 'first');
        range.setStart(a[0], a[1]);
        range.setEnd(b[0], b[1]);
      }
    }
    const mS = document.createElement('span');
    const mE = document.createElement('span');
    mS.className = mE.className = 'ps-mark';
    const rE = range.cloneRange();
    rE.collapse(false);
    rE.insertNode(mE);
    const rS = range.cloneRange();
    rS.collapse(true);
    rS.insertNode(mS);
    liftOut(mS, kind);
    liftOut(mE, kind);
    const inner = document.createRange();
    inner.setStartAfter(mS);
    inner.setEndBefore(mE);
    for (const el of [...root.querySelectorAll(kind === 'code' ? 'code' : 'span.ps-spoiler')]) {
      if (inner.intersectsNode(el)) unwrapEl(el);
    }
    if (!on) {
      inner.setStartAfter(mS);
      inner.setEndBefore(mE);
      const node = document.createElement(FMT[kind][0]);
      if (FMT[kind][1]) node.className = FMT[kind][1];
      node.appendChild(inner.extractContents());
      inner.insertNode(node);
    }
    const out = document.createRange();
    out.setStartAfter(mS);
    out.setEndBefore(mE);
    sel.removeAllRanges();
    sel.addRange(out);
    mS.remove();
    mE.remove();
    resync();
    remember();
  }

  /** Drops empty code or spoiler boxes and the leftover styling a browser copies onto new text. */
  function tidy() {
    const root = ref.current;
    if (!root) return;
    const sel = window.getSelection();
    let caret = sel && sel.rangeCount && sel.isCollapsed && root.contains(sel.anchorNode) ? [sel.anchorNode, sel.anchorOffset] : null;
    let changed = false;
    const keepCaret = el => {
      if (caret && (caret[0] === el || el.contains(caret[0])) && caret[0].nodeType !== 3) {
        const t = document.createTextNode('');
        el.parentNode.insertBefore(t, el);
        caret = [t, 0];
      }
    };
    for (const el of [...root.querySelectorAll('code, span.ps-spoiler')]) {
      if (!isBlank(el)) continue;
      if (caret && (caret[0] === el || el.contains(caret[0]))) {
        const t = document.createTextNode('');
        el.parentNode.insertBefore(t, el);
        caret = [t, 0];
      }
      el.remove();
      changed = true;
    }
    for (const el of [...root.querySelectorAll('span, font')]) {
      if (el.classList.contains('ps-spoiler') || el.classList.contains('ps-chip') || el.closest('.ps-chip')) continue;
      const st = el.style;
      const deco = (st.textDecoration || '') + ' ' + (st.textDecorationLine || '');
      const meaningful = st.fontWeight === 'bold' || Number(st.fontWeight) >= 600 || st.fontStyle === 'italic' || deco.includes('underline') || deco.includes('line-through');
      if (meaningful) {
        for (const p of ['background-color', 'font-family', 'font-size', 'color', 'padding', 'border-radius']) st.removeProperty(p);
        continue;
      }
      keepCaret(el);
      unwrapEl(el);
      changed = true;
    }
    if (changed && caret && caret[0].isConnected) {
      const r = document.createRange();
      r.setStart(caret[0], Math.min(caret[1], caret[0].nodeType === 3 ? caret[0].nodeValue.length : caret[0].childNodes.length));
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }

  function onInput(e) {
    tidy();
    const composing = e && e.nativeEvent && e.nativeEvent.isComposing;
    if (!composing && ref.current && psNeedsCanon(ref.current)) resync();
    else emit();
  }

  /** Replacing or deleting all of a code or spoiler span removes the span too, so new text starts plain. */
  function replaceWholeFormat(e) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return false;
    const typing = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (!typing && e.key !== 'Backspace' && e.key !== 'Delete') return false;
    const range = sel.getRangeAt(0);
    let grew = false;
    for (const kind of ['code', 'spoiler']) {
      for (const end of [range.startContainer, range.endContainer]) {
        const a = fmtAncestor(end, kind);
        if (!a) continue;
        const whole = document.createRange();
        whole.selectNodeContents(a);
        const blank = (n1, o1, n2, o2) => {
          const r = document.createRange();
          r.setStart(n1, o1);
          r.setEnd(n2, o2);
          return !r.toString().replace(/\u200b/g, '');
        };
        const fromStart = range.compareBoundaryPoints(0, whole) <= 0 || blank(whole.startContainer, whole.startOffset, range.startContainer, range.startOffset);
        const toEnd = range.compareBoundaryPoints(2, whole) >= 0 || blank(range.endContainer, range.endOffset, whole.endContainer, whole.endOffset);
        if (fromStart && toEnd) {
          if (range.compareBoundaryPoints(0, whole) >= 0) range.setStartBefore(a);
          if (range.compareBoundaryPoints(2, whole) <= 0) range.setEndAfter(a);
          grew = true;
        }
      }
    }
    if (!grew) return false;
    e.preventDefault();
    range.deleteContents();
    if (typing) {
      const t = document.createTextNode(e.key);
      range.insertNode(t);
      range.setStartAfter(t);
    }
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    tidy();
    resync();
    remember();
    return true;
  }

  function onKeyDown(e) {
    if (!multiline && e.key === 'Enter') { e.preventDefault(); return; }
    if (replaceWholeFormat(e)) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
      const k = e.key.toLowerCase();
      if (k === 'b' || k === 'i' || k === 'u') {
        e.preventDefault();
        exec(k === 'b' ? 'bold' : k === 'i' ? 'italic' : 'underline');
      }
    }
  }

  function onPaste(e) {
    e.preventDefault();
    let text = e.clipboardData.getData('text/plain');
    if (!multiline) text = text.replace(/\s*\n\s*/g, ' ');
    document.execCommand('insertText', false, text);
    emit();
  }

  function onBlur() {
    remember();
    const el = ref.current;
    if (el && /\{[a-zA-Z0-9_.:-]+\}/.test(el.textContent)) {
      el.innerHTML = psMdToHtml(lastMd.current || '', t => psChipHtml(t, tokens), multiline);
    }
  }

  const editable = (
    <div
      ref={ref}
      className={`ps-ce${multiline ? ' multi' : ''}`}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-multiline={multiline}
      data-placeholder={placeholder || (multiline ? 'Write the message...' : '')}
      onInput={onInput}
      onKeyDown={onKeyDown}
      onKeyUp={remember}
      onMouseUp={remember}
      onBlur={onBlur}
      onPaste={onPaste}
    />
  );

  if (!multiline) {
    return (
      <div className="ps-single">
        {editable}
        <PsInsertMenu tokens={tokens} onPick={insertToken} label="Insert" />
      </div>
    );
  }

  const tb = (cmd, label, title, style) => (
    <button type="button" className={active[cmd] ? 'on' : ''} title={title} onMouseDown={e => e.preventDefault()} onClick={() => exec(cmd)} style={style}>{label}</button>
  );

  return (
    <div className="ps-rt">
      <div className="ps-tool">
        {mode !== 'raw' && (
          <>
            {tb('bold', 'B', 'Bold (Ctrl+B)', { fontWeight: 700 })}
            {tb('italic', 'I', 'Italic (Ctrl+I)', { fontStyle: 'italic' })}
            {tb('underline', 'U', 'Underline (Ctrl+U)', { textDecoration: 'underline' })}
            {tb('strikeThrough', 'S', 'Strikethrough', { textDecoration: 'line-through' })}
            <button type="button" title="Code (press again to remove)" className={active.code ? 'on' : ''} onMouseDown={e => e.preventDefault()} onClick={() => toggleFmt('code')} style={{ fontFamily: 'monospace' }}>{'</>'}</button>
            <button type="button" title="Spoiler: hidden until clicked (press again to remove)" className={active.spoiler ? 'on' : ''} onMouseDown={e => e.preventDefault()} onClick={() => toggleFmt('spoiler')}>Spoiler</button>
            <span className="ps-sep" />
            <select title="Text size" value="" onMouseDown={remember} onChange={e => { if (e.target.value) exec('formatBlock', e.target.value); }}>
              <option value="">Text size</option>
              <option value="DIV">Normal</option>
              <option value="H1">Big heading</option>
              <option value="H2">Heading</option>
              <option value="H3">Small heading</option>
            </select>
            <button type="button" title="Quote" onMouseDown={e => e.preventDefault()} onClick={() => exec('formatBlock', 'BLOCKQUOTE')}>Quote</button>
            <button type="button" title="Bulleted list" onMouseDown={e => e.preventDefault()} onClick={() => exec('insertUnorderedList')}>List</button>
            <span className="ps-sep" />
          </>
        )}
        <PsInsertMenu tokens={tokens} onPick={insertToken} />
        <span className="ps-sp" />
        <span className="ps-seg" title="How to edit the text">
          {[['visual', 'Visual'], ['raw', 'Markdown'], ['both', 'Both']].map(([k, l]) => (
            <button type="button" key={k} className={mode === k ? 'on' : ''} onClick={() => { lastMd.current = null; setMode(k); }}>{l}</button>
          ))}
        </span>
      </div>
      {mode !== 'raw' && editable}
      {mode !== 'visual' && (
        <textarea
          className={`ps-rawta${mode === 'raw' ? ' alone' : ''}`}
          value={md}
          spellCheck={false}
          placeholder="Discord markdown: **bold**, *italic*, {user}"
          onChange={e => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

// ---- Pickers

function PsPicker({ value, onChange, options, ctx, customLabel = 'Something else...', customHelp }) {
  const known = options.some(o => o.value === value);
  const [custom, setCustom] = useState(!known && value !== undefined && value !== '');
  const isCustom = custom || (!known && value !== '' && value !== undefined);
  const groups = [];
  for (const o of options) {
    let g = groups.find(x => x.name === (o.group || ''));
    if (!g) groups.push((g = { name: o.group || '', items: [] }));
    g.items.push(o);
  }
  return (
    <div>
      <select className="ps-wide" value={isCustom ? '__custom' : value ?? ''} onChange={e => {
        if (e.target.value === '__custom') { setCustom(true); onChange(''); } else { setCustom(false); onChange(e.target.value); }
      }}>
        {groups.map(g => (g.name
          ? <optgroup key={g.name} label={g.name}>{g.items.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</optgroup>
          : g.items.map(o => <option key={o.value} value={o.value}>{o.label}</option>)))}
        <option value="__custom">{customLabel}</option>
      </select>
      {isCustom && (
        <div style={{ marginTop: 6 }}>
          <PsRichText multiline={false} value={value} onChange={onChange} tokens={ctx.tokens} placeholder="Paste an ID or insert a value" />
          {customHelp && <div className="ps-help">{customHelp}</div>}
        </div>
      )}
    </div>
  );
}

function psSettingRefs(ctx, type) {
  const kinds = type === 'role' ? { role: 'The role', roles: 'The roles' } : type === 'channel' ? { channel: 'The channel' } : {};
  return ((ctx.plugin && ctx.plugin.settings) || []).filter(d => d.id && kinds[d.type])
    .map(d => ({ value: `{setting.${d.id}}`, label: `${kinds[d.type]} each server sets in "${d.label || d.id}"`, group: 'Server settings' }));
}

function psOptionRefs(ctx, type) {
  const refs = ((ctx.flow && ctx.flow.inputs) || []).filter(x => x.type === type && x.name)
    .map(x => ({ value: `{input.${x.name}.id}`, label: `The one in input "${x.label || x.name}"`, group: 'Flow inputs' }));
  refs.push(...psSettingRefs(ctx, type));
  const t = ctx.trigger;
  if (!t || t.type !== 'slashCommand') return refs;
  return [...refs, ...(t.options || []).filter(o => o.type === type && o.name).map(o => ({ value: `{option.${o.name}.id}`, label: `The one picked in "${o.name}"`, group: 'From the command' }))];
}

function PsChannelPicker({ value, onChange, ctx, allowAny }) {
  const kind = ctx.trigger && ctx.trigger.type;
  const here = PS_MEMBER_EVENTS.includes(kind) ? "The server's welcome channel" : kind === 'timer' ? 'The channel it was planned in' : 'The channel where it happened';
  const options = [];
  if (allowAny) options.push({ value: '', label: 'Any channel' });
  else if (PS_NO_MEMBER.includes(kind)) options.push({ value: '', label: 'Pick a channel' });
  else options.push({ value: '{channel.id}', label: here });
  options.push(...psOptionRefs(ctx, 'channel'));
  for (const c of (ctx.guild && ctx.guild.channels) || []) options.push({ value: c.id, label: `#${c.name}`, group: c.parent ? `Channels in ${c.parent}` : 'Channels' });
  if (!ctx.guild) options.push({ value: '__none', label: ctx.guildUnread ? 'The channels could not be read' : 'Start the bot with GUILD_ID set to list channels', group: 'Channels' });
  return <PsPicker value={value} onChange={v => onChange(v === '__none' ? value : v)} options={options} ctx={ctx} customLabel="Another channel (ID)..." customHelp="Right-click a channel in Discord with Developer Mode on, then Copy Channel ID." />;
}

function PsRolePicker({ value, onChange, ctx, allowAny }) {
  const options = [{ value: '', label: allowAny ? 'Any role' : 'Pick a role' }, ...psOptionRefs(ctx, 'role')];
  for (const r of (ctx.guild && ctx.guild.roles) || []) {
    if (!r.managed && r.name !== '@everyone') options.push({ value: r.id, label: `@${r.name}`, group: 'Roles' });
  }
  return <PsPicker value={value} onChange={onChange} options={options} ctx={ctx} customLabel="Another role (ID)..." />;
}

function PsUserPicker({ value, onChange, ctx }) {
  const options = [{ value: '', label: 'The user who started it' }, ...psOptionRefs(ctx, 'user')];
  return <PsPicker value={value} onChange={onChange} options={options} ctx={ctx} customLabel="Someone else (ID or value)..." />;
}

function PsScope({ value, onChange }) {
  const testOnly = value !== false;
  return (
    <div className="ps-scope">
      <button type="button" className={testOnly ? 'on' : ''} onClick={() => onChange(true)}>
        <strong>Test server only</strong>Updates in seconds. Use this while you build.
      </button>
      <button type="button" className={!testOnly ? 'on' : ''} onClick={() => onChange(false)}>
        <strong>All servers</strong>Every server the bot is in. Discord can take up to an hour to show it.
      </button>
    </div>
  );
}

function PsVariablePicker({ value, onChange, ctx }) {
  const vars = ctx.plugin.variables || [];
  return (
    <div className="ps-row">
      <select style={{ flex: 1 }} value={vars.some(v => v.name === value) ? value : ''} onChange={e => {
        if (e.target.value === '__new') {
          const name = (prompt('Name for the new saved value (letters, numbers, dashes)', '') || '').trim();
          if (name) { ctx.addVariable(name); onChange(name); }
        } else onChange(e.target.value);
      }}>
        <option value="">Pick a saved value</option>
        {vars.map(v => <option key={v.name} value={v.name}>{v.name} ({PS_SCOPE_LABELS[v.scope] || v.scope})</option>)}
        <option value="__new">New saved value...</option>
      </select>
    </div>
  );
}

function PsChoices({ value, onChange, ctx }) {
  const list = value || [];
  return (
    <div>
      {list.map((c, i) => (
        <div className="ps-row" key={i}>
          <div style={{ flex: 1 }}><PsRichText multiline={false} value={c} tokens={ctx.tokens} onChange={v => onChange(list.map((x, j) => (j === i ? v : x)))} placeholder={`Choice ${i + 1}`} /></div>
          <button type="button" className="ps-iconbtn" title="Remove" onClick={() => onChange(list.filter((_, j) => j !== i))}><PsIcon name="trash" size={13} /></button>
        </div>
      ))}
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...list, ''])}>Add a choice</button>
    </div>
  );
}

function PsEmbed({ value, onChange, ctx }) {
  if (!value) return <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange({ title: '', description: '', color: '#5865F2' })}>Add an embed</button>;
  const set = (k, v) => onChange({ ...value, [k]: v });
  return (
    <div className="ps-card2">
      <div className="ps-f"><span className="ps-flabel">Title</span><PsRichText multiline={false} value={value.title || ''} tokens={ctx.tokens} onChange={v => set('title', v)} /></div>
      <div className="ps-f"><span className="ps-flabel">Text</span><PsRichText value={value.description || ''} tokens={ctx.tokens} onChange={v => set('description', v)} placeholder="The embed's main text" /></div>
      <div className="ps-row">
        <div className="ps-color">
          <input type="color" value={/^#[0-9a-f]{6}$/i.test(value.color || '') ? value.color : '#5865F2'} onChange={e => set('color', e.target.value)} title="Side color" />
          <span className="ps-help" style={{ margin: 0 }}>Side color</span>
        </div>
      </div>
      <div className="ps-f"><span className="ps-flabel">Footer</span><PsRichText multiline={false} value={value.footer || ''} tokens={ctx.tokens} onChange={v => set('footer', v)} /></div>
      <div className="ps-f"><span className="ps-flabel">Image link</span><input type="text" className="ps-wide" placeholder="https://..." value={value.imageUrl || ''} onChange={e => set('imageUrl', e.target.value)} /></div>
      <button type="button" className="ps-link" onClick={() => onChange(undefined)}>Remove the embed</button>
    </div>
  );
}

function PsButtons({ value, onChange, ctx }) {
  const list = value || [];
  const set = (i, b) => onChange(list.map((x, j) => (j === i ? b : x)));
  const max = (ctx.catalog.limits && ctx.catalog.limits.buttonsMax) || 5;
  return (
    <div>
      {list.map((b, i) => {
        const hasTrigger = psHasButtonTrigger(ctx, b.buttonId);
        return (
          <div className="ps-card2" key={i}>
            <div className="ps-row">
              <input type="text" style={{ flex: 1 }} placeholder="Button text" value={b.label || ''} onChange={e => set(i, { ...b, label: e.target.value })} />
              <select value={b.style || 'primary'} onChange={e => set(i, { ...b, style: e.target.value })}>
                {PS_BUTTON_STYLES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
              <button type="button" className="ps-iconbtn" title="Remove" onClick={() => onChange(list.filter((_, j) => j !== i))}><PsIcon name="trash" size={13} /></button>
            </div>
            {b.style === 'link'
              ? <input type="text" className="ps-wide" placeholder="https://..." value={b.url || ''} onChange={e => set(i, { ...b, url: e.target.value })} />
              : (
                <div>
                  <input type="text" className="ps-wide" placeholder="Button name, e.g. claim" value={b.buttonId || ''} onChange={e => set(i, { ...b, buttonId: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-') })} />
                  {b.buttonId && !hasTrigger && (
                    <div className="ps-help">Nothing happens when it is pressed yet. <button type="button" className="ps-link" onClick={() => ctx.addButtonTrigger(b.buttonId)}>Add what happens when it is pressed</button></div>
                  )}
                  {b.buttonId && hasTrigger && <div className="ps-help">Pressing it starts the <PsVal>{b.buttonId}</PsVal> button trigger.</div>}
                  <div className="ps-flabel" style={{ marginTop: 6 }}>Value it carries (optional)</div>
                  <PsRichText value={b.value || ''} onChange={v => set(i, { ...b, value: v || undefined })} tokens={ctx.tokens} multiline={false} placeholder="For example a member's ID" />
                  <div className="ps-help">The flow it starts can use this, such as which member the button is about. After values are filled in it must be up to 25 letters, digits or dashes; an ID fits.</div>
                </div>
              )}
          </div>
        );
      })}
      {list.length < max && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
          const id = psNextId('button', ctx.plugin.triggers.filter(t => t.type === 'button').map(t => t.buttonId).concat(list.map(x => x.buttonId)));
          onChange([...list, { label: 'Click me', style: 'primary', buttonId: id }]);
        }}>Add a button</button>
      )}
    </div>
  );
}

function PsOptions({ value, onChange }) {
  const list = value || [];
  const set = (i, o) => onChange(list.map((x, j) => (j === i ? o : x)));
  return (
    <div>
      {list.map((o, i) => (
        <div className="ps-card2" key={i}>
          <div className="ps-row">
            <input type="text" style={{ flex: 1 }} placeholder="name" value={o.name || ''} onChange={e => set(i, { ...o, name: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })} />
            <select value={o.type || 'string'} onChange={e => set(i, { ...o, type: e.target.value })}>
              {PS_OPTION_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
            <button type="button" className="ps-iconbtn" title="Remove" onClick={() => onChange(list.filter((_, j) => j !== i))}><PsIcon name="trash" size={13} /></button>
          </div>
          <input type="text" className="ps-wide" placeholder="What to fill in (shown in Discord)" value={o.description || ''} onChange={e => set(i, { ...o, description: e.target.value })} />
          <label className="ps-switch" style={{ marginTop: 6 }}><input type="checkbox" checked={!o.required} onChange={e => set(i, { ...o, required: !e.target.checked })} />Optional</label>
        </div>
      ))}
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...list, { name: psNextId('option', list.map(x => x.name)).replace('-', ''), description: '', type: 'string', required: false }])}>Add an option</button>
    </div>
  );
}

/** One emoji: typed as a standard emoji, :name: or a server emoji's name, or picked from common ones. */
function PsEmojiInput({ value, onChange, label = 'Emoji' }) {
  const [open, setOpen] = useState(false);
  const btn = useRef(null);
  const menu = useRef(null);
  psUseOutsideClose(open, setOpen, btn, menu);
  return (
    <span className="ps-emoji">
      <input type="text" aria-label={label} placeholder="Emoji" value={value || ''} onChange={e => onChange(e.target.value || undefined)} title="A standard emoji, :name:, or a server emoji's name" />
      <button type="button" ref={btn} className="ps-iconbtn" title="Pick an emoji" aria-label="Pick an emoji" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><span aria-hidden="true">{value ? <span dangerouslySetInnerHTML={{ __html: psEmojiHtml(value) }} /> : '\ud83d\ude42'}</span></button>
      <PsPopover anchor={btn} open={open} menuRef={menu} width={280}>
        <div className="ps-mg">Common emojis. Type :name: for any other, or a server emoji's name.</div>
        <div className="ps-emojigrid">
          {PS_EMOJIS.map(([name, ch]) => <button key={name} type="button" title={`:${name}:`} aria-label={name.replace(/_/g, ' ')} onClick={() => { onChange(ch); setOpen(false); }}>{ch}</button>)}
        </div>
        {value && <button type="button" className="ps-mi" onClick={() => { onChange(undefined); setOpen(false); }}>No emoji</button>}
      </PsPopover>
    </span>
  );
}

function PsMenuEditor({ value, onChange, ctx }) {
  const max = (ctx.catalog.limits && ctx.catalog.limits.menuChoicesMax) || 25;
  if (!value) {
    return (
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
        const taken = ctx.plugin.triggers.filter(t => t.type === 'menu').map(t => t.menuId);
        onChange({ menuId: psNextId('menu', taken), placeholder: 'Pick one', maxPick: 1, choices: [{ label: 'Option 1', value: 'option-1' }, { label: 'Option 2', value: 'option-2' }] });
      }}>Add a dropdown menu</button>
    );
  }
  const choices = value.choices || [];
  const set = (k, v) => onChange({ ...value, [k]: v });
  const setChoice = (i, c) => set('choices', choices.map((x, j) => (j === i ? c : x)));
  const hasTrigger = ctx.plugin.triggers.some(t => t.type === 'menu' && t.menuId === value.menuId);
  return (
    <div className="ps-card2">
      <div className="ps-row">
        <div className="ps-f" style={{ flex: 1 }}>
          <span className="ps-flabel">Menu name</span>
          <input type="text" className="ps-wide" placeholder="colors" value={value.menuId || ''} onChange={e => set('menuId', e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} />
        </div>
        <div className="ps-f" style={{ flex: 2 }}>
          <span className="ps-flabel">Text before a pick</span>
          <PsRichText multiline={false} value={value.placeholder || ''} tokens={ctx.tokens} onChange={v => set('placeholder', v)} placeholder="Pick one" />
        </div>
      </div>
      <span className="ps-flabel">Choices</span>
      {choices.map((c, i) => (
        <div className="ps-row" key={i}>
          <PsEmojiInput value={c.emoji} onChange={emoji => setChoice(i, { ...c, emoji })} label={`Emoji of choice ${i + 1}`} />
          <input type="text" style={{ flex: 2 }} placeholder="Label people see" value={c.label || ''} onChange={e => setChoice(i, { ...c, label: e.target.value })} />
          <input type="text" style={{ flex: 1 }} placeholder="Value" title="What {menu.value} gives. Leave empty to use the label." value={c.value || ''} onChange={e => setChoice(i, { ...c, value: e.target.value })} />
          <input type="text" style={{ flex: 2 }} placeholder="Description (optional)" value={c.description || ''} onChange={e => setChoice(i, { ...c, description: e.target.value })} />
          <button type="button" className="ps-iconbtn" title="Remove" onClick={() => set('choices', choices.filter((_, j) => j !== i))}><PsIcon name="trash" size={13} /></button>
        </div>
      ))}
      {choices.length < max && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
          const n = choices.length + 1;
          set('choices', [...choices, { label: `Option ${n}`, value: psNextId('option', choices.map(c => c.value)) }]);
        }}>Add a choice</button>
      )}
      <label className="ps-switch" style={{ marginTop: 8 }}><input type="checkbox" checked={!!value.fromList} onChange={e => set('fromList', e.target.checked ? psNewListSource(ctx) : undefined)} />Add a choice for each record of a saved list</label>
      {value.fromList && <PsListSource value={value.fromList} onChange={v => set('fromList', v)} ctx={ctx} cap={max} gives="{menu.value}" />}
      <div className="ps-row" style={{ marginTop: 8 }}>
        <label className="ps-sub" htmlFor="ps-maxpick">How many can be picked at once</label>
        <input id="ps-maxpick" type="number" min="1" max={value.fromList ? max : Math.max(1, choices.length)} style={{ width: 70 }} value={value.maxPick || 1} onChange={e => set('maxPick', Math.max(1, Number(e.target.value) || 1))} />
      </div>
      {value.menuId && !hasTrigger && (
        <div className="ps-help">Nothing happens on a pick yet. <button type="button" className="ps-link" onClick={() => ctx.addMenuTrigger(value.menuId)}>Add what happens when someone picks</button></div>
      )}
      {value.menuId && hasTrigger && <div className="ps-help">A pick starts the <PsVal>{value.menuId}</PsVal> menu trigger.</div>}
      <button type="button" className="ps-link" onClick={() => onChange(undefined)}>Remove the menu</button>
    </div>
  );
}

const PS_FIELD_STYLES = [{ value: 'short', label: 'One line' }, { value: 'paragraph', label: 'Several lines' }];

const PS_FORM_KINDS = [
  { value: 'text', label: 'Typed answer' },
  { value: 'choice', label: 'Pick from a menu' },
  { value: 'radio', label: 'Round buttons (pick one)' },
  { value: 'checkboxes', label: 'Tick boxes (pick several)' },
  { value: 'tick', label: 'One tick box' },
  { value: 'user', label: 'Pick members' },
  { value: 'role', label: 'Pick roles' },
  { value: 'channel', label: 'Pick channels' },
];
const PS_FORM_CHOICE_KINDS = ['choice', 'radio', 'checkboxes'];
const PS_FORM_MENTION_KINDS = ['user', 'role', 'channel'];
const PS_FORM_CHECKS = [
  { value: '', label: 'Any text' },
  { value: 'number', label: 'A number' },
  { value: 'whole', label: 'A whole number' },
  { value: 'duration', label: 'A length of time, such as 2h' },
  { value: 'link', label: 'A web link' },
];
const PS_LIST_SORTS = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'highest', label: 'Highest number first' },
  { value: 'lowest', label: 'Lowest number first' },
  { value: 'random', label: 'In random order' },
];

/** A new list source on the plugin's first list, showing its first text field. */
function psNewListSource(ctx) {
  const c = (ctx.plugin.collections || [])[0];
  return { collection: c ? c.name : '', label: psListLabel(c), sort: 'newest' };
}

function psListLabel(c) {
  const fields = (c && c.fields) || [];
  const f = fields.find(x => x.type === 'text') || fields[0];
  return f ? `{record.${f.name}}` : '{record.id}';
}

/** Where choices or buttons come from: one per record of a saved list, filtered and in order. */
function PsListSource({ value, onChange, ctx, cap, gives }) {
  const v = value || {};
  const c = psCollectionOf(ctx, v);
  const set = (k, x) => onChange({ ...v, [k]: x });
  return (
    <div className="ps-card2 ps-listsrc">
      <span className="ps-flabel">From the saved list</span>
      <PsCollectionPicker value={v.collection || ''} onChange={name => {
        const next = (ctx.plugin.collections || []).find(x => x.name === name);
        onChange({ ...v, collection: name, label: psListLabel(next), match: [], sortBy: undefined });
      }} ctx={ctx} />
      {c && (
        <>
          <span className="ps-flabel">Each one shows</span>
          <PsRichText multiline={false} value={v.label || ''} tokens={ctx.tokens} onChange={x => set('label', x)} placeholder="{record.name}" />
          <span className="ps-flabel">Line under it (optional)</span>
          <PsRichText multiline={false} value={v.description || ''} tokens={ctx.tokens} onChange={x => set('description', x || undefined)} placeholder="{record.seats} seats" />
          <span className="ps-flabel">What {gives || 'a pick'} gives (optional)</span>
          <PsRichText multiline={false} value={v.value || ''} tokens={ctx.tokens} onChange={x => set('value', x || undefined)} placeholder="The record number" />
          <div className="ps-help">Left empty, it gives the record number, which Find in a list can look up.</div>
          <span className="ps-flabel">Only records where</span>
          <PsRecordMatch value={v.match} onChange={x => set('match', x)} ctx={ctx} obj={v} />
          <div className="ps-row" style={{ marginTop: 6 }}>
            <select aria-label="Order" value={v.sort || 'newest'} onChange={e => set('sort', e.target.value)}>
              {PS_LIST_SORTS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <label className="ps-sub" htmlFor="ps-listlimit">At most</label>
            <input id="ps-listlimit" type="number" min="1" max={cap} style={{ width: 70 }} value={v.limit || cap} onChange={e => set('limit', Math.max(1, Math.min(cap, Number(e.target.value) || cap)))} />
          </div>
          {['highest', 'lowest'].includes(v.sort) && <PsRecordField value={v.sortBy || ''} onChange={x => set('sortBy', x)} ctx={ctx} obj={v} numbersOnly />}
        </>
      )}
    </div>
  );
}

function PsFieldChoices({ f, onChange, ctx }) {
  const kind = f.kind;
  const cap = kind === 'choice' ? (ctx.catalog.limits && ctx.catalog.limits.menuChoicesMax) || 25 : (ctx.catalog.limits && ctx.catalog.limits.formOptionsMax) || 10;
  const choices = f.choices || [];
  const setChoice = (i, c) => onChange({ ...f, choices: choices.map((x, j) => (j === i ? c : x)) });
  return (
    <div>
      <span className="ps-flabel">Choices</span>
      {choices.map((c, i) => (
        <div className="ps-row" key={i}>
          <input type="text" style={{ flex: 2 }} placeholder="Label people see" value={c.label || ''} onChange={e => setChoice(i, { ...c, label: e.target.value })} />
          <input type="text" style={{ flex: 1 }} placeholder="Value" title="What the answer gives. Leave empty to use the label." value={c.value || ''} onChange={e => setChoice(i, { ...c, value: e.target.value })} />
          <input type="text" style={{ flex: 2 }} placeholder="Line under it (optional)" value={c.description || ''} onChange={e => setChoice(i, { ...c, description: e.target.value })} />
          <button type="button" className="ps-iconbtn" title="Remove" onClick={() => onChange({ ...f, choices: choices.filter((_, j) => j !== i) })}><PsIcon name="trash" size={13} /></button>
        </div>
      ))}
      {choices.length < cap && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange({ ...f, choices: [...choices, { label: `Option ${choices.length + 1}`, value: psNextId('option', choices.map(c => c.value)) }] })}>Add a choice</button>
      )}
      <label className="ps-switch" style={{ marginTop: 8 }}><input type="checkbox" checked={!!f.fromList} onChange={e => onChange({ ...f, fromList: e.target.checked ? psNewListSource(ctx) : undefined })} />Add a choice for each record of a saved list</label>
      {f.fromList && <PsListSource value={f.fromList} onChange={v => onChange({ ...f, fromList: v })} ctx={ctx} cap={cap} gives="the answer" />}
      {kind === 'radio' && <div className="ps-help">Round buttons need at least 2 choices. With only one, the form shows a menu instead.</div>}
    </div>
  );
}

function PsFieldPicks({ f, onChange }) {
  const num = v => (v === '' ? undefined : Math.max(0, Number(v) || 0));
  return (
    <div className="ps-row" style={{ marginTop: 6 }}>
      <label className="ps-sub">Picks</label>
      <input type="number" min="0" style={{ width: 70 }} aria-label="Fewest picks" placeholder="Fewest" value={f.minPick ?? ''} onChange={e => onChange({ ...f, minPick: num(e.target.value) })} />
      <input type="number" min="1" style={{ width: 70 }} aria-label="Most picks" placeholder="Most" value={f.maxPick ?? ''} onChange={e => onChange({ ...f, maxPick: num(e.target.value) || undefined })} />
    </div>
  );
}

/** A field switched to another kind keeps its question, name and line under it. */
function psFieldOfKind(f, kind) {
  const keep = { id: f.id, label: f.label, description: f.description, style: f.style || 'short', required: f.required };
  if (kind === 'text') return { ...keep, placeholder: f.placeholder, maxLength: f.maxLength };
  if (PS_FORM_CHOICE_KINDS.includes(kind)) {
    const choices = f.choices && f.choices.length ? f.choices : [{ label: 'Option 1', value: 'option-1' }, { label: 'Option 2', value: 'option-2' }];
    return { ...keep, kind, choices, fromList: f.fromList, ...(kind === 'choice' ? { placeholder: f.placeholder } : {}) };
  }
  if (kind === 'tick') return { ...keep, kind };
  return { ...keep, kind, placeholder: f.placeholder };
}

function PsFormFields({ value, onChange, ctx }) {
  const list = value || [];
  const max = (ctx.catalog.limits && ctx.catalog.limits.formFieldsMax) || 5;
  const set = (i, f) => onChange(list.map((x, j) => (j === i ? f : x)));
  const numOrNone = v => (v === '' ? undefined : Number(v));
  return (
    <div>
      {list.map((f, i) => {
        const kind = f.kind || 'text';
        const setF = next => set(i, next);
        return (
          <div className="ps-card2" key={i}>
            <div className="ps-row">
              <input type="text" style={{ flex: 2 }} placeholder={kind === 'tick' ? 'What ticking it means, e.g. I agree to the rules' : 'Question people see'} value={f.label || ''} onChange={e => setF({ ...f, label: e.target.value })} />
              <select aria-label="Kind of answer" value={kind} onChange={e => setF(psFieldOfKind(f, e.target.value))}>
                {PS_FORM_KINDS.map(k => <option key={k.value} value={k.value}>{k.label}</option>)}
              </select>
              <button type="button" className="ps-iconbtn" title="Remove" onClick={() => onChange(list.filter((_, j) => j !== i))}><PsIcon name="trash" size={13} /></button>
            </div>
            <div className="ps-row">
              <input type="text" style={{ flex: 1 }} placeholder="name" title="Insert the answer as {form.name}" value={f.id || ''} onChange={e => setF({ ...f, id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-') })} />
              {(kind === 'text' || kind === 'choice' || PS_FORM_MENTION_KINDS.includes(kind)) && (
                <input type="text" style={{ flex: 2 }} placeholder={kind === 'text' ? 'Hint inside the box (optional)' : 'Text before a pick (optional)'} value={f.placeholder || ''} onChange={e => setF({ ...f, placeholder: e.target.value })} />
              )}
              {kind === 'text' && (
                <>
                  <select aria-label="Answer size" value={f.style || 'short'} onChange={e => setF({ ...f, style: e.target.value })}>
                    {PS_FIELD_STYLES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                  <input type="number" min="1" style={{ width: 90 }} placeholder="Max length" title="Longest answer allowed" value={f.maxLength ?? ''} onChange={e => setF({ ...f, maxLength: numOrNone(e.target.value) })} />
                </>
              )}
            </div>
            <input type="text" className="ps-wide" placeholder="Line under the question (optional)" value={f.description || ''} onChange={e => setF({ ...f, description: e.target.value || undefined })} />
            {kind === 'text' && (
              <div className="ps-row" style={{ marginTop: 6 }}>
                <label className="ps-sub">The answer must be</label>
                <select aria-label="Check on the answer" value={f.check || ''} onChange={e => setF({ ...f, check: e.target.value || undefined, ...(['number', 'whole'].includes(e.target.value) ? {} : { min: undefined, max: undefined }) })}>
                  {PS_FORM_CHECKS.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                </select>
                {['number', 'whole'].includes(f.check) && (
                  <>
                    <input type="number" style={{ width: 80 }} aria-label="Smallest answer" placeholder="From" value={f.min ?? ''} onChange={e => setF({ ...f, min: numOrNone(e.target.value) })} />
                    <input type="number" style={{ width: 80 }} aria-label="Largest answer" placeholder="To" value={f.max ?? ''} onChange={e => setF({ ...f, max: numOrNone(e.target.value) })} />
                  </>
                )}
              </div>
            )}
            {PS_FORM_CHOICE_KINDS.includes(kind) && <PsFieldChoices f={{ ...f, kind }} onChange={setF} ctx={ctx} />}
            {(kind === 'choice' || kind === 'checkboxes' || PS_FORM_MENTION_KINDS.includes(kind)) && <PsFieldPicks f={f} onChange={setF} />}
            <label className="ps-switch" style={{ marginTop: 6 }}><input type="checkbox" checked={kind === 'tick' ? f.required !== true : f.required === false} onChange={e => setF({ ...f, required: !e.target.checked })} />Optional</label>
            {kind === 'tick' && f.required === true && <div className="ps-help">The form can only be sent with this ticked.</div>}
            {f.id && <div className="ps-help">Insert the answer as <PsVal>{f.label || f.id}</PsVal> from the <strong>Form answers</strong> group.</div>}
          </div>
        );
      })}
      {list.length < max && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...list, { id: psNextId('answer', list.map(x => x.id)), label: '', style: 'short', required: true }])}>Add a field</button>
      )}
      <div className="ps-help">When an answer does not pass its check, the form goes back to the member with their answers kept. Use Send the form back for your own checks.</div>
    </div>
  );
}

function PsFormPicker({ value, onChange, ctx }) {
  const forms = ctx.plugin.triggers.filter(t => t.type === 'form');
  return (
    <div>
      <select className="ps-wide" value={value || ''} onChange={e => onChange(e.target.value)}>
        <option value="">Pick a form</option>
        {forms.map(f => <option key={f.id} value={f.formId}>{f.title || f.formId}</option>)}
      </select>
      <button type="button" className="ps-link" onClick={() => onChange(ctx.addFormTrigger())}>Make a new form</button>
      {value && !forms.some(f => f.formId === value) && <div className="ps-help">This plugin has no form named <PsVal>{value}</PsVal>.</div>}
    </div>
  );
}

function PsMessageRefPicker({ value, onChange, ctx }) {
  const tokens = ctx.tokens || [];
  const has = t => tokens.some(x => x.token === t);
  const options = [{ value: '', label: 'Pick a message' }];
  if (has('message.link')) {
    const kinds = new Set(psFlowStarts(ctx).map(t => t.type));
    options.push({ value: '{message.link}', label: kinds.size === 1 && kinds.has('message') ? 'The message that started it' : 'The message the button or menu is on' });
  }
  for (const t of tokens.filter(x => x.kept)) options.push({ value: `{${t.token}}`, label: `The message kept as "${t.token.slice(5)}"`, group: 'Sent earlier in this run' });
  for (const c of ctx.plugin.collections || []) {
    for (const f of c.fields || []) {
      if (f.type === 'text' && f.name && has(`record.${f.name}`)) options.push({ value: `{record.${f.name}}`, label: `The link in "${f.name}" of the record found`, group: 'Saved in a list' });
    }
  }
  if (has('timer.value')) options.push({ value: '{timer.value}', label: 'The value the plan carries', group: 'Carried' });
  if (has('button.value')) options.push({ value: '{button.value}', label: 'The value the button carries', group: 'Carried' });
  const seen = new Set();
  const unique = options.filter(o => (seen.has(o.value) ? false : (seen.add(o.value), true)));
  return <PsPicker value={value} onChange={onChange} options={unique} ctx={ctx} customLabel="A message link..." customHelp="In Discord, right-click a message and pick Copy Message Link, then paste it here." />;
}

function psFlowStarts(ctx) {
  if (ctx.flow) return psFlowTriggers(ctx.plugin, ctx.flow).map(x => x.t);
  return ctx.trigger ? [ctx.trigger] : [];
}

function PsTimerPicker({ value, onChange, ctx }) {
  const timers = ctx.plugin.triggers.filter(t => t.type === 'timer' && t.timerId);
  return (
    <div>
      <select className="ps-wide" value={value || ''} onChange={e => onChange(e.target.value)}>
        <option value="">Pick a planned run</option>
        {timers.map(t => <option key={t.id} value={t.timerId}>{t.timerId}</option>)}
      </select>
      <button type="button" className="ps-link" onClick={() => onChange(ctx.addTimerTrigger())}>Make a new planned run</button>
      {value && !timers.some(t => t.timerId === value) && <div className="ps-help">This plugin has no Planned time reached trigger named <PsVal>{value}</PsVal>.</div>}
    </div>
  );
}

const PS_RECORD_TYPES = [
  { value: 'text', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'user', label: 'User' },
  { value: 'time', label: 'Time' },
];

const PS_MATCH_OPS = [
  { value: 'equals', label: 'is' },
  { value: 'notEquals', label: 'is not' },
  { value: 'contains', label: 'contains' },
  { value: 'startsWith', label: 'starts with' },
  { value: 'greaterThan', label: 'is more than' },
  { value: 'lessThan', label: 'is less than' },
  { value: 'isEmpty', label: 'is empty' },
  { value: 'isNotEmpty', label: 'is not empty' },
];

function psCollectionOf(ctx, obj) {
  return (ctx.plugin.collections || []).find(c => c.name === obj.collection) || null;
}

function PsCollectionPicker({ value, onChange, ctx }) {
  const lists = ctx.plugin.collections || [];
  return (
    <div>
      <div className="ps-row">
        <select style={{ flex: 1 }} value={lists.some(c => c.name === value) ? value : ''} onChange={e => {
          if (e.target.value === '__new') onChange(ctx.addCollection());
          else onChange(e.target.value);
        }}>
          <option value="">Pick a list</option>
          {lists.map(c => <option key={c.name} value={c.name}>{c.name} ({(c.fields || []).map(f => f.name).join(', ') || 'no fields yet'})</option>)}
          <option value="__new">Make a new list...</option>
        </select>
      </div>
      {value && !lists.some(c => c.name === value) && <div className="ps-help">This plugin has no list named <PsVal>{value}</PsVal>.</div>}
      <button type="button" className="ps-link" onClick={ctx.openDetails}>Change the lists and their fields</button>
    </div>
  );
}

function PsRecordValues({ value, onChange, ctx, obj }) {
  const c = psCollectionOf(ctx, obj);
  if (!c) return <div className="ps-help">Pick a list first.</div>;
  const values = value || {};
  return (
    <div>
      {(c.fields || []).map(f => (
        <div className="ps-f" key={f.name} style={{ marginBottom: 6 }}>
          <span className="ps-sub"><PsVal>{f.name}</PsVal> {(PS_RECORD_TYPES.find(t => t.value === f.type) || PS_RECORD_TYPES[0]).label.toLowerCase()}</span>
          <PsRichText multiline={false} value={values[f.name] || ''} tokens={ctx.tokens} placeholder={f.type === 'number' ? '0' : f.type === 'user' ? 'Insert a user' : ''} onChange={v => onChange({ ...values, [f.name]: v })} />
        </div>
      ))}
    </div>
  );
}

function PsRecordMatch({ value, onChange, ctx, obj }) {
  const c = psCollectionOf(ctx, obj);
  const list = value || [];
  if (!c) return <div className="ps-help">Pick a list first.</div>;
  const set = (i, m) => onChange(list.map((x, j) => (j === i ? m : x)));
  const max = (ctx.catalog.limits && ctx.catalog.limits.recordMatchMax) || 3;
  return (
    <div>
      {list.map((m, i) => (
        <div className="ps-card2" key={i}>
          <div className="ps-row">
            <select value={m.field || ''} onChange={e => set(i, { ...m, field: e.target.value })}>
              <option value="">Field</option>
              {(c.fields || []).map(f => <option key={f.name} value={f.name}>{f.name}</option>)}
            </select>
            <select value={m.op || 'equals'} onChange={e => set(i, { ...m, op: e.target.value })}>
              {PS_MATCH_OPS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <button type="button" className="ps-iconbtn" title="Remove" onClick={() => onChange(list.filter((_, j) => j !== i))}><PsIcon name="trash" size={13} /></button>
          </div>
          {!['isEmpty', 'isNotEmpty'].includes(m.op) && (
            <PsRichText multiline={false} value={m.value || ''} tokens={ctx.tokens} placeholder="Value" onChange={v => set(i, { ...m, value: v })} />
          )}
        </div>
      ))}
      {list.length < max && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...list, { field: (c.fields[0] || {}).name || '', op: 'equals', value: '' }])}>Add a filter</button>
      )}
    </div>
  );
}

function PsRecordField({ value, onChange, ctx, obj, numbersOnly }) {
  const c = psCollectionOf(ctx, obj);
  if (!c) return <div className="ps-help">Pick a list first.</div>;
  const fields = (c.fields || []).filter(f => !numbersOnly || f.type === 'number');
  return (
    <select className="ps-wide" value={fields.some(f => f.name === value) ? value : ''} onChange={e => onChange(e.target.value)}>
      <option value="">Pick a field</option>
      {fields.map(f => <option key={f.name} value={f.name}>{f.name} ({(PS_RECORD_TYPES.find(t => t.value === f.type) || PS_RECORD_TYPES[0]).label.toLowerCase()})</option>)}
    </select>
  );
}

/** One form field from the catalog. `obj` is the block or trigger the field belongs to. */
const PS_PANEL_PERMISSIONS = [
  { value: 'manageGuild', label: 'Manage Server' },
  { value: 'administrator', label: 'Administrator' },
  { value: 'manageRoles', label: 'Manage Roles' },
  { value: 'manageChannels', label: 'Manage Channels' },
  { value: 'manageMessages', label: 'Manage Messages' },
  { value: 'moderateMembers', label: 'Timeout Members' },
  { value: 'none', label: 'No permission needed' },
];

const PS_ACCESS_TRIGGERS = ['slashCommand', 'contextMenu', 'button', 'menu', 'form', 'message'];

/** Who may start a trigger: a permission, roles, and the roles each server picks in a setting. */
function PsAccess({ value, onChange, ctx }) {
  const a = value || {};
  const set = patch => {
    const next = { ...a, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined || next[k] === '' || (Array.isArray(next[k]) && next[k].length === 0)) delete next[k];
    onChange(Object.keys(next).length ? next : undefined);
  };
  const roleSettings = ((ctx.plugin && ctx.plugin.settings) || []).filter(d => d.id && (d.type === 'role' || d.type === 'roles'));
  const perm = PS_PANEL_PERMISSIONS.find(x => x.value === a.permission);
  const parts = [];
  if (perm && a.permission !== 'none') parts.push(`members with ${perm.label}`);
  const roleCount = (a.roles || []).length;
  const rs = roleSettings.find(d => d.id === a.rolesSetting);
  if (roleCount || rs) parts.push(`with ${[roleCount ? `one of ${roleCount} role${roleCount === 1 ? '' : 's'}` : '', rs ? `a role set in "${rs.label || rs.id}"` : ''].filter(Boolean).join(' or ')}`);
  const isMessage = ctx.trigger && ctx.trigger.type === 'message';
  return (
    <div className="ps-access">
      <div className="ps-flabel">Who may use it</div>
      <div className="ps-help" style={{ marginTop: 0 }}>{parts.length ? `Only ${parts.join(', and ')}.` : 'Anyone in the server.'}</div>
      <div className="ps-f">
        <span className="ps-flabel">Permission they need</span>
        <select className="ps-wide" value={a.permission || 'none'} onChange={e => set({ permission: e.target.value === 'none' ? undefined : e.target.value })}>
          {PS_PANEL_PERMISSIONS.map(x => <option key={x.value} value={x.value}>{x.label}</option>)}
        </select>
      </div>
      <div className="ps-f">
        <span className="ps-flabel">Roles each server picks</span>
        <select className="ps-wide" value={a.rolesSetting || ''} onChange={e => {
          if (e.target.value === '__new') { const id = ctx.addSetting && ctx.addSetting('roles', 'Allowed roles'); if (id) set({ rolesSetting: id }); return; }
          set({ rolesSetting: e.target.value || undefined });
        }}>
          <option value="">None</option>
          {roleSettings.map(d => <option key={d.id} value={d.id}>{d.label || d.id}</option>)}
          {ctx.addSetting && <option value="__new">Make an "Allowed roles" setting...</option>}
        </select>
        <div className="ps-help">Server admins fill it in the bot's settings panel. Left empty there, it limits no one.</div>
      </div>
      <div className="ps-f">
        <span className="ps-flabel">Roles in every server</span>
        <PsIdList value={a.roles} onChange={roles => set({ roles })} ctx={ctx} kind="role" empty="No fixed roles. Role ids differ per server, so a setting usually fits better." />
      </div>
      {!isMessage && (
        <div className="ps-f">
          <span className="ps-flabel">What others are told</span>
          <PsRichText multiline={false} value={a.deny || ''} tokens={ctx.tokens} onChange={v => set({ deny: v })} placeholder="You are not allowed to use this." />
          <div className="ps-help">Only they see it.</div>
        </div>
      )}
      {isMessage && <div className="ps-help">Messages from anyone else are ignored without an answer.</div>}
    </div>
  );
}

/** A list of role or member ids, added one at a time. */
function PsIdList({ value, onChange, ctx, kind, empty }) {
  const ids = value || [];
  const [typed, setTyped] = useState('');
  const roles = (ctx.guild && ctx.guild.roles) || [];
  const nameOf = id => {
    if (kind !== 'role') return id;
    const r = roles.find(x => x.id === id);
    return r ? `@${r.name}` : id;
  };
  const okId = v => /^\d{17,20}$/.test(v);
  return (
    <div className="ps-idlist">
      {ids.length === 0 && <div className="ps-help" style={{ marginTop: 0 }}>{empty}</div>}
      {ids.map((id, i) => (
        <div key={id} className="ps-row">
          <span style={{ flex: 1 }}><PsVal>{nameOf(id)}</PsVal></span>
          <button type="button" className="ps-link" onClick={() => onChange(ids.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      {kind === 'role' && roles.length > 0
        ? (
          <select className="ps-wide" aria-label="Add a role" value="" onChange={e => { if (e.target.value && !ids.includes(e.target.value)) onChange([...ids, e.target.value]); }}>
            <option value="">Add a role...</option>
            {roles.filter(r => !ids.includes(r.id)).map(r => <option key={r.id} value={r.id}>@{r.name}</option>)}
          </select>
        )
        : (
          <div className="ps-row">
            <input type="text" style={{ flex: 1 }} aria-label={kind === 'role' ? 'Role ID' : 'Member ID'} placeholder={kind === 'role' ? 'A role ID' : "A member's ID"} value={typed} onChange={e => setTyped(e.target.value.replace(/\D/g, ''))} />
            <button type="button" className="btn btn-secondary btn-sm" disabled={!okId(typed) || ids.includes(typed)} onClick={() => { onChange([...ids, typed]); setTyped(''); }}>Add</button>
          </div>
        )}
    </div>
  );
}

/** Where a panel is listed and who may open it; edited on its Panel opened trigger. */
function PsPanelSettings({ panel, ctx }) {
  const limits = ctx.catalog.limits || {};
  const set = (key, v) => ctx.setPanel(panel.id, { ...panel, [key]: v });
  const access = panel.access || {};
  const setAccess = (key, v) => ctx.setPanel(panel.id, { ...panel, access: { ...access, [key]: v } });
  const [idText, setIdText] = useState(panel.id);
  useEffect(() => { setIdText(panel.id); }, [panel.id]);
  return (
    <div className="ps-panelset">
      <div className="ps-row">
        <div className="ps-f" style={{ flex: 2 }}><span className="ps-flabel">Panel name</span><input type="text" className="ps-wide" maxLength={limits.panelNameMax || 45} value={panel.name || ''} onChange={e => set('name', e.target.value)} /></div>
        <div className="ps-f" style={{ width: 70 }}><span className="ps-flabel">Icon</span><input type="text" className="ps-wide" maxLength={8} placeholder="🧩" value={panel.icon || ''} onChange={e => set('icon', e.target.value || undefined)} /></div>
      </div>
      <div className="ps-f"><span className="ps-flabel">Description</span><input type="text" className="ps-wide" maxLength={limits.panelDescriptionMax || 100} placeholder="Shown in the list of panels" value={panel.description || ''} onChange={e => set('description', e.target.value)} /></div>
      <div className="ps-row">
        <div className="ps-f" style={{ flex: 2 }}><span className="ps-flabel">Listed under</span><input type="text" className="ps-wide" maxLength={limits.panelCategoryMax || 32} placeholder="Plugins" value={panel.category || ''} onChange={e => set('category', e.target.value || undefined)} /></div>
        <div className="ps-f" style={{ width: 90 }}><span className="ps-flabel">Order</span><input type="number" className="ps-wide" min={0} max={999} placeholder="Any" value={panel.order ?? ''} onChange={e => set('order', e.target.value === '' ? undefined : Number(e.target.value))} /></div>
      </div>
      <div className="ps-f">
        <span className="ps-flabel">Panel id</span>
        <input type="text" className="ps-wide" value={idText} onChange={e => setIdText(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} onBlur={() => { if (idText && idText !== panel.id) ctx.renamePanel(panel.id, idText); else setIdText(panel.id); }} />
        <div className="ps-help">Triggers and Open a panel blocks follow a new id.</div>
      </div>
      <div className="ps-flabel" style={{ marginTop: 10 }}>Who may open it</div>
      <div className="ps-f">
        <span className="ps-sub">Discord permission they need</span>
        <select className="ps-wide" value={access.permission || 'manageGuild'} onChange={e => setAccess('permission', e.target.value)}>
          {PS_PANEL_PERMISSIONS.map(x => <option key={x.value} value={x.value}>{x.label}</option>)}
        </select>
      </div>
      <div className="ps-f">
        <span className="ps-sub">And one of the roles each server picks</span>
        <select className="ps-wide" value={access.rolesSetting || ''} onChange={e => {
          if (e.target.value === '__new') { const id = ctx.addSetting && ctx.addSetting('roles', 'Allowed roles'); if (id) setAccess('rolesSetting', id); return; }
          setAccess('rolesSetting', e.target.value || undefined);
        }}>
          <option value="">None</option>
          {((ctx.plugin && ctx.plugin.settings) || []).filter(d => d.id && (d.type === 'role' || d.type === 'roles')).map(d => <option key={d.id} value={d.id}>{d.label || d.id}</option>)}
          {ctx.addSetting && <option value="__new">Make an "Allowed roles" setting...</option>}
        </select>
        <div className="ps-help">Server admins fill it in the bot's settings panel. Left empty there, it limits no one.</div>
      </div>
      <div className="ps-f"><span className="ps-sub">And one of these roles, in every server</span><PsIdList kind="role" value={access.roles} onChange={v => setAccess('roles', v)} ctx={ctx} empty="No fixed roles: the permission decides." /></div>
      <div className="ps-f"><span className="ps-sub">Only these members</span><PsIdList kind="user" value={access.users} onChange={v => setAccess('users', v)} ctx={ctx} empty="Anyone who passes the checks above." /></div>
      <div className="ps-f"><label className="ps-switch"><input type="checkbox" checked={!!panel.requiresChannel} onChange={e => set('requiresChannel', e.target.checked || undefined)} />Ask which channel it is for, as Panel channel</label></div>
      <div className="ps-f"><label className="ps-switch"><input type="checkbox" checked={!!panel.persistent} onChange={e => set('persistent', e.target.checked || undefined)} />Post it as a message everyone can see, instead of a private one</label></div>
      <div className="ps-help">The panel system adds its Return and Close buttons under every page, and lists the panel in the admin panel and the web UI.</div>
      <button type="button" className="ps-link" style={{ color: '#f23f43' }} onClick={() => { if (confirm(`Delete the panel "${panel.name || panel.id}"? Its triggers stay and say what is missing.`)) ctx.removePanel(panel.id); }}>Delete this panel</button>
    </div>
  );
}

function PsPanelPicker({ value, onChange, ctx, withSettings }) {
  const panels = ctx.plugin.panels || [];
  const limits = ctx.catalog.limits || {};
  const panel = panels.find(x => x.id === value);
  return (
    <div>
      <select className="ps-wide" value={panel ? value : ''} onChange={e => {
        if (e.target.value === '__new') {
          const id = ctx.newPanelId();
          onChange(id);
          ctx.addPanel(id);
        } else onChange(e.target.value);
      }}>
        <option value="">Pick a panel</option>
        {panels.map(x => <option key={x.id} value={x.id}>{x.icon ? `${x.icon} ` : ''}{x.name || x.id}</option>)}
        {panels.length < (limits.panelsMax || 3) && <option value="__new">Make a new panel...</option>}
      </select>
      {value && !panel && <div className="ps-help">This plugin has no panel <PsVal>{value}</PsVal>.</div>}
      {panel && withSettings && <PsPanelSettings panel={panel} ctx={ctx} />}
      {panel && !withSettings && <div className="ps-help">Its name and who may open it are set on its Panel opened trigger.</div>}
    </div>
  );
}

function PsField({ field, obj, onChange, ctx }) {
  if (field.kind === 'blocks' || !psFieldVisible(field, obj)) return null;
  const v = obj[field.key];
  const set = next => onChange({ ...obj, [field.key]: next });
  let input = null;
  switch (field.kind) {
    case 'text':
      input = <input type="text" className="ps-wide" placeholder={field.placeholder || ''} value={v ?? ''} onChange={e => set(e.target.value)} />;
      break;
    case 'number':
      input = <input type="number" style={{ width: 120 }} value={v ?? ''} onChange={e => set(e.target.value === '' ? '' : Number(e.target.value))} />;
      break;
    case 'boolean':
      return (
        <div className="ps-f">
          <label className="ps-switch"><input type="checkbox" checked={field.key === 'ignoreBots' ? v !== false : !!v} onChange={e => set(e.target.checked)} />{field.label}</label>
          {field.help && <div className="ps-help">{field.help}</div>}
        </div>
      );
    case 'select':
      input = <select className="ps-wide" value={v ?? ''} onChange={e => set(e.target.value)}>{(field.choices || []).map(c => <option key={c.value} value={c.value}>{c.label}</option>)}</select>;
      break;
    case 'richtext':
      input = <PsRichText value={v ?? ''} tokens={ctx.tokens} onChange={set} placeholder={field.placeholder} />;
      break;
    case 'smarttext':
      if (field.key === 'right' && obj.op === 'hasRole') input = <PsRolePicker value={v ?? ''} onChange={set} ctx={ctx} />;
      else input = <PsRichText multiline={false} value={v ?? ''} tokens={ctx.tokens} onChange={set} placeholder={field.placeholder} />;
      break;
    case 'channel':
      input = <PsChannelPicker value={v ?? ''} onChange={set} ctx={ctx} allowAny={field.key === 'channelId' && ctx.trigger === obj} />;
      break;
    case 'role':
      input = <PsRolePicker value={v ?? ''} onChange={set} ctx={ctx} allowAny={ctx.trigger === obj} />;
      break;
    case 'user':
      input = <PsUserPicker value={v ?? ''} onChange={set} ctx={ctx} />;
      break;
    case 'choices':
      input = <PsChoices value={v} onChange={set} ctx={ctx} />;
      break;
    case 'message':
      return <PsMessageField block={obj} onChange={onChange} ctx={ctx} />;
    case 'embed':
      input = <PsEmbed value={v} onChange={set} ctx={ctx} />;
      break;
    case 'buttons':
      input = <PsButtons value={v} onChange={set} ctx={ctx} />;
      break;
    case 'options':
      input = <PsOptions value={v} onChange={set} />;
      break;
    case 'menu':
      input = <PsMenuEditor value={v} onChange={set} ctx={ctx} />;
      break;
    case 'formfields':
      input = <PsFormFields value={v} onChange={set} ctx={ctx} />;
      break;
    case 'form':
      input = <PsFormPicker value={v ?? ''} onChange={set} ctx={ctx} />;
      break;
    case 'timer':
      input = <PsTimerPicker value={v ?? ''} onChange={set} ctx={ctx} />;
      break;
    case 'messageref':
      input = <PsMessageRefPicker value={v ?? ''} onChange={set} ctx={ctx} />;
      break;
    case 'variable':
      input = <PsVariablePicker value={v ?? ''} onChange={set} ctx={ctx} />;
      break;
    case 'scope':
      input = <PsScope value={v} onChange={set} />;
      break;
    case 'emoji':
      input = <PsEmojiInput value={v} onChange={set} label={field.label} />;
      break;
    case 'collection':
      input = <PsCollectionPicker value={v ?? ''} onChange={set} ctx={ctx} />;
      break;
    case 'panel':
      input = <PsPanelPicker value={v ?? ''} onChange={set} ctx={ctx} withSettings={ctx.trigger === obj && obj.type === 'panelOpened'} />;
      break;
    case 'recordvalues':
      input = <PsRecordValues value={v} onChange={set} ctx={ctx} obj={obj} />;
      break;
    case 'recordmatch':
      input = <PsRecordMatch value={v} onChange={set} ctx={ctx} obj={obj} />;
      break;
    case 'recordfield':
      input = <PsRecordField value={v ?? ''} onChange={set} ctx={ctx} obj={obj} numbersOnly={field.key === 'sortBy' || (field.key === 'field' && obj.op && obj.op !== 'set')} />;
      break;
    default:
      input = <input type="text" className="ps-wide" value={v ?? ''} onChange={e => set(e.target.value)} />;
  }
  return (
    <div className="ps-f">
      <span className="ps-flabel">{field.label}</span>
      {input}
      {field.help && <div className="ps-help">{field.help}</div>}
    </div>
  );
}

// ---- Discord-style preview

function psPreviewChoices(f, tokens) {
  const fixed = (f.choices || []).map(c => ({ label: c.label || c.value || 'Choice', description: c.description }));
  if (f.fromList && f.fromList.collection) {
    const label = psSampleText(f.fromList.label || '', tokens) || 'A record';
    const description = f.fromList.description ? psSampleText(f.fromList.description, tokens) : undefined;
    fixed.push({ label: `${label} (one per record of ${f.fromList.collection})`, description });
  }
  return fixed;
}

function PsFormPreview({ form, tokens }) {
  const inline = s => psMdToHtml(s || '', t => psSampleHtml(t, tokens), false, true);
  return (
    <div className="ps-mform" aria-label="Preview of the form in Discord">
      <div className="ps-mft" dangerouslySetInnerHTML={{ __html: inline(form.title || 'Form') }} />
      {(form.fields || []).map((f, i) => {
        const kind = f.kind || 'text';
        const star = (kind === 'tick' ? f.required === true : f.required !== false) ? ' *' : '';
        const desc = f.description ? <div className="ps-mfd">{f.description}</div> : null;
        if (kind === 'tick') {
          return (
            <div key={i} data-kind="tick">
              <div className="ps-mftick"><span className="ps-mfbox" />{f.label || f.id}{star}</div>
              {desc}
            </div>
          );
        }
        let body;
        if (kind === 'radio' || kind === 'checkboxes') {
          body = psPreviewChoices(f, tokens).map((c, j) => (
            <div className="ps-mfo" key={j}><span className={kind === 'radio' ? 'ps-mfdot' : 'ps-mfbox'} /><span>{c.label}{c.description && <small><br />{c.description}</small>}</span></div>
          ));
        } else if (kind === 'text') {
          body = <div className={`ps-mfi${f.style === 'paragraph' ? ' tall' : ''}`}>{f.placeholder || ''}</div>;
        } else {
          const what = { choice: 'Make a selection', user: 'Pick members', role: 'Pick roles', channel: 'Pick channels' }[kind];
          body = <div className="ps-mfi ps-mfsel"><span>{f.placeholder || what}</span><span>▾</span></div>;
        }
        return (
          <div key={i} data-kind={kind}>
            <div className="ps-mfl">{f.label || f.id}{star}</div>
            {desc}
            {body}
          </div>
        );
      })}
    </div>
  );
}

function PsMessagePreview({ block, tokens }) {
  return <PsMsgView block={block} msg={psMsgOf(block)} tokens={tokens} sel={null} />;
}

// ---- Message designer: classic messages (text, embeds, rows) and the modern layout (parts), edited from the preview

const PS_MSG_TYPES = ['reply', 'sendMessage', 'sendDM', 'editMessage', 'replyToMessage'];

/** Older blocks keep one embed, a button list and a menu; the designer works on embeds and rows. */
function psUpgradeMessage(block) {
  if (!block || !PS_MSG_TYPES.includes(block.type)) return block;
  if (!('embed' in block) && !('buttons' in block) && !('menu' in block)) return block;
  const next = { ...block };
  const embeds = Array.isArray(block.embeds) ? block.embeds : block.embed ? [block.embed] : [];
  let rows = Array.isArray(block.rows) ? block.rows : null;
  if (!rows) {
    rows = [];
    if (block.buttons && block.buttons.length) rows.push({ buttons: block.buttons });
    if (block.menu) rows.push({ menu: block.menu });
  }
  delete next.embed; delete next.buttons; delete next.menu;
  if (embeds.length) next.embeds = embeds; else delete next.embeds;
  if (rows.length) next.rows = rows; else delete next.rows;
  return next;
}

function psUpgradeBlocks(blocks) {
  return (blocks || []).map(b => {
    let n = psUpgradeMessage(b);
    if (Array.isArray(n.then)) n = { ...n, then: psUpgradeBlocks(n.then) };
    if (Array.isArray(n.else)) n = { ...n, else: psUpgradeBlocks(n.else) };
    return n;
  });
}

function psMsgOf(block) {
  const b = psUpgradeMessage(block);
  return b.layout === 'modern'
    ? { layout: 'modern', parts: b.parts || [] }
    : { layout: 'classic', content: b.content || '', embeds: b.embeds || [], rows: b.rows || [] };
}

/** Writes the designer's message back onto the block, dropping what the other layout used. */
function psMsgOnto(block, msg) {
  const next = { ...block };
  for (const k of ['layout', 'content', 'embeds', 'rows', 'parts', 'embed', 'buttons', 'menu']) delete next[k];
  if (msg.layout === 'modern') return { ...next, layout: 'modern', parts: msg.parts || [] };
  next.content = msg.content || '';
  if ((msg.embeds || []).length) next.embeds = msg.embeds;
  if ((msg.rows || []).length) next.rows = msg.rows;
  return next;
}

function psPartCount(parts) {
  let n = 0;
  for (const p of parts || []) {
    if (p.type === 'section') n += 2 + (p.button || p.thumbnailUrl ? 1 : 0);
    else if (p.type === 'row') n += 1 + (p.menu ? 1 : p.listButtons ? Math.min(p.listButtons.limit || 5, 5) : (p.buttons || []).length);
    else if (p.type === 'container') n += 1 + psPartCount(p.parts);
    else n += 1;
  }
  return n;
}

function psPartText(parts) {
  let n = 0;
  for (const p of parts || []) {
    if (p.type === 'text' || p.type === 'section') n += (p.content || '').length;
    if (p.type === 'container') n += psPartText(p.parts);
  }
  return n;
}

function psEmbedChars(embeds) {
  let n = 0;
  for (const e of embeds || []) {
    n += (e.title || '').length + (e.description || '').length + (e.footer || '').length + (e.author || '').length;
    for (const f of e.fields || []) n += (f.name || '').length + (f.value || '').length;
  }
  return n;
}

/** Every button of the message, with the path the designer selects it by. */
function psMsgButtons(msg) {
  const out = [];
  if (msg.layout === 'modern') {
    const walk = (parts, base) => (parts || []).forEach((p, i) => {
      const at = [...base, i];
      if (p.type === 'row') (p.buttons || []).forEach((b, j) => out.push({ b, path: [...at, 'buttons', j] }));
      if (p.type === 'section' && p.button) out.push({ b: p.button, path: [...at, 'button'] });
      if (p.type === 'container') walk(p.parts, [...at, 'parts']);
    });
    walk(msg.parts, ['parts']);
  } else {
    (msg.rows || []).forEach((r, i) => (r.buttons || []).forEach((b, j) => out.push({ b, path: ['rows', i, 'buttons', j] })));
  }
  return out;
}

function psMsgSummary(msg) {
  if (msg.layout === 'modern') {
    const n = psPartCount(msg.parts);
    return n ? `Modern layout, ${n} piece${n === 1 ? '' : 's'}` : 'Modern layout, empty';
  }
  const bits = [];
  if (msg.content) bits.push('text');
  if (msg.embeds.length) bits.push(`${msg.embeds.length} embed${msg.embeds.length === 1 ? '' : 's'}`);
  if (msg.rows.length) bits.push(`${msg.rows.length} row${msg.rows.length === 1 ? '' : 's'}`);
  return bits.length ? `Classic: ${bits.join(', ')}` : 'Classic, empty';
}

// Paths into a message: ['content'], ['embeds', i], ['embeds', i, 'fields', j], ['rows', i], ['rows', i, 'buttons', j],
// ['rows', i, 'menu'], ['parts', i], ['parts', i, 'parts', j], [...part, 'button'].

function psMsgGet(msg, path) {
  let v = msg;
  for (const k of path) v = v == null ? undefined : v[k];
  return v;
}

function psMsgSet(msg, path, value) {
  if (path.length === 0) return value;
  const [k, ...rest] = path;
  const here = Array.isArray(msg) ? msg.slice() : { ...(msg || {}) };
  const next = psMsgSet(here[k], rest, value);
  if (next === undefined) {
    if (Array.isArray(here)) here.splice(k, 1); else delete here[k];
  } else here[k] = next;
  return here;
}

function psMsgRemove(msg, path) {
  return psMsgSet(msg, path, undefined);
}

/** The list an element sits in and its index, or null when it is not in a list (content, a menu, a section's button). */
function psMsgSlot(path) {
  const last = path[path.length - 1];
  return typeof last === 'number' ? { list: path.slice(0, -1), index: last } : null;
}

function psMsgMove(msg, path, dir) {
  const slot = psMsgSlot(path);
  if (!slot) return [msg, path];
  const list = psMsgGet(msg, slot.list) || [];
  const to = slot.index + dir;
  if (to < 0 || to >= list.length) return [msg, path];
  const next = list.slice();
  [next[slot.index], next[to]] = [next[to], next[slot.index]];
  return [psMsgSet(msg, slot.list, next), [...slot.list, to]];
}

function psMsgInsert(msg, listPath, index, item) {
  const list = (psMsgGet(msg, listPath) || []).slice();
  list.splice(index, 0, item);
  return psMsgSet(msg, listPath, list);
}

/** Classic to modern: text stays text, each embed becomes a colored box, rows stay rows. */
function psToModern(msg) {
  const parts = [];
  if (msg.content) parts.push({ type: 'text', content: msg.content });
  for (const e of msg.embeds || []) {
    const inner = [];
    const head = [e.author, e.title ? `## ${e.title}` : '', e.description].filter(Boolean).join('\n');
    if (head) inner.push(e.thumbnailUrl ? { type: 'section', content: head, thumbnailUrl: e.thumbnailUrl } : { type: 'text', content: head });
    for (const f of e.fields || []) inner.push({ type: 'text', content: `**${f.name}**\n${f.value}` });
    if (e.imageUrl) inner.push({ type: 'gallery', images: [{ url: e.imageUrl }] });
    if (e.footer) inner.push({ type: 'text', content: e.footer });
    if (inner.length) parts.push({ type: 'container', ...(e.color ? { color: e.color } : {}), parts: inner });
  }
  for (const r of msg.rows || []) parts.push({ type: 'row', ...r });
  return { layout: 'modern', parts };
}

/** Modern to classic: text outside boxes becomes the message text, each box an embed, buttons go into rows. */
function psToClassic(msg) {
  const texts = [];
  const embeds = [];
  const rows = [];
  const addButton = b => {
    const last = rows[rows.length - 1];
    if (last && last.buttons && last.buttons.length < 5) last.buttons = [...last.buttons, b];
    else rows.push({ buttons: [b] });
  };
  const walk = (parts, embed) => {
    for (const p of parts || []) {
      if (p.type === 'text' || p.type === 'section') {
        if (embed) embed.description = [embed.description, p.content].filter(Boolean).join('\n');
        else texts.push(p.content);
        if (p.type === 'section' && p.button) addButton(p.button);
        if (p.type === 'section' && p.thumbnailUrl && embed && !embed.thumbnailUrl) embed.thumbnailUrl = p.thumbnailUrl;
      } else if (p.type === 'gallery') {
        const url = (p.images || [])[0] && p.images[0].url;
        if (url && embed && !embed.imageUrl) embed.imageUrl = url;
        else if (url) embeds.push({ imageUrl: url });
      } else if (p.type === 'row') {
        rows.push(p.menu ? { menu: p.menu } : p.listButtons ? { listButtons: p.listButtons } : { buttons: p.buttons || [] });
      } else if (p.type === 'container') {
        const e = { ...(p.color ? { color: p.color } : {}), description: '' };
        walk(p.parts, e);
        if (!e.description) delete e.description;
        embeds.push(e);
      }
    }
  };
  walk(msg.parts, null);
  return { layout: 'classic', content: texts.join('\n'), embeds: embeds.slice(0, 10), rows: rows.slice(0, 5) };
}

/** "flows[0].actions[1].then[0]" for a block, the start of its issue paths. */
function psBlockIssuePath(flowIndex, path) {
  let s = `flows[${flowIndex}].actions`;
  for (const k of path || []) s += typeof k === 'number' ? `[${k}]` : `.${k}`;
  return s;
}

const PS_MSG_STRUCT = ['embeds', 'fields', 'rows', 'buttons', 'parts', 'menu', 'button'];

/** ".rows[1].buttons[0].label" to ['rows', 1, 'buttons', 0]: the element an issue belongs to. */
function psMsgIssueSel(rest) {
  const tokens = [];
  const re = /\.([A-Za-z]+)|\[(\d+)\]/g;
  let m;
  while ((m = re.exec(rest || ''))) tokens.push(m[1] !== undefined ? m[1] : Number(m[2]));
  if (tokens[0] === 'content') return ['content'];
  if (tokens[0] === 'embed') return ['embeds', 0];
  if (tokens[0] === 'buttons') tokens.splice(0, 1, 'rows', 0, 'buttons');
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (typeof t === 'number') { out.push(t); continue; }
    if (!PS_MSG_STRUCT.includes(t)) break;
    out.push(t);
  }
  while (out.length && typeof out[out.length - 1] === 'string' && !['menu', 'button'].includes(out[out.length - 1])) out.pop();
  return out;
}

function psMsgIssues(issues, prefix) {
  const at = psIssuesAt(issues, prefix);
  const tag = kind => it => ({ ...it, kind, sel: psMsgIssueSel(it.path.slice(prefix.length)) });
  return [...at.errors.map(tag('error')), ...at.warnings.map(tag('warning'))];
}

function psNewPart(type, ctx) {
  const id = psNextId('button', ctx.plugin.triggers.filter(t => t.type === 'button').map(t => t.buttonId));
  switch (type) {
    case 'text': return { type: 'text', content: 'New text' };
    case 'section': return { type: 'section', content: 'Text with a button beside it', button: { label: 'Open', style: 'primary', buttonId: id } };
    case 'gallery': return { type: 'gallery', images: [{ url: '' }] };
    case 'separator': return { type: 'separator', divider: true };
    case 'row': return { type: 'row', buttons: [{ label: 'Click me', style: 'primary', buttonId: id }] };
    case 'listrow': return { type: 'row', listButtons: { ...psNewListSource(ctx), limit: 5, buttonId: id, style: 'primary' } };
    case 'menu': return { type: 'row', menu: { menuId: psNextId('menu', ctx.plugin.triggers.filter(t => t.type === 'menu').map(t => t.menuId)), placeholder: 'Pick one', maxPick: 1, choices: [{ label: 'Option 1', value: 'option-1' }, { label: 'Option 2', value: 'option-2' }] } };
    case 'container': return { type: 'container', color: '#5865F2', parts: [{ type: 'text', content: '## A heading\nSome text in a box.' }] };
    default: return null;
  }
}

const PS_PART_CHOICES = [
  { type: 'text', label: 'Text', icon: 'message', help: 'Formatted text, headings and lists' },
  { type: 'section', label: 'Text with a button or picture', icon: 'button', help: 'A button or a small picture beside the text' },
  { type: 'gallery', label: 'Pictures', icon: 'image', help: 'Up to 10 pictures in a grid' },
  { type: 'separator', label: 'Line or space', icon: 'line', help: 'Splits the message' },
  { type: 'row', label: 'Row of buttons', icon: 'button', help: 'Up to 5 buttons side by side' },
  { type: 'menu', label: 'Dropdown menu', icon: 'menu', help: 'A list to pick from' },
  { type: 'listrow', label: 'Buttons from a saved list', icon: 'button', help: 'One button for each record, up to 5' },
  { type: 'container', label: 'Box', icon: 'box', help: 'A colored box that holds other parts', top: true },
];

function PsPartAdd({ onAdd, inBox, label = 'Add' }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef(null);
  const menuRef = useRef(null);
  psUseOutsideClose(open, setOpen, anchor, menuRef);
  return (
    <span className="ps-madd">
      <button type="button" ref={anchor} className="ps-maddbtn" onClick={e => { e.stopPropagation(); setOpen(!open); }} aria-haspopup="menu" aria-expanded={open}>
        <PsIcon name="plus" size={12} />{label}
      </button>
      <PsPopover anchor={anchor} open={open} width={290} menuRef={menuRef}>
        {PS_PART_CHOICES.filter(c => !(inBox && c.top)).map(c => (
          <button key={c.type} type="button" className="ps-mi" role="menuitem" onClick={() => { setOpen(false); onAdd(c.type); }}>
            <PsIcon name={c.icon} /><span>{c.label}<small>{c.help}</small></span>
          </button>
        ))}
      </PsPopover>
    </span>
  );
}

// ---- The preview, which is also where the message is edited

/** In the designer: the move, copy and remove buttons drawn beside the part that is picked. */
let psMsgToolsContext = null;
const psToolsContext = () => psMsgToolsContext || (psMsgToolsContext = React.createContext(null));

function PsMx({ path, sel, onSelect, className = '', children, label, style }) {
  const selected = !!sel && psSamePath(path, sel);
  const inside = !!sel && !selected && psStartsWith(sel, path);
  const tools = React.useContext(psToolsContext());
  return (
    <div
      className={`ps-mx ${className}${selected ? ' sel' : ''}${inside ? ' within' : ''}`}
      style={style}
      data-msgpath={path.join('.')}
      aria-label={label}
      onClick={e => { if (!onSelect) return; e.stopPropagation(); if (!selected) onSelect(path); }}
    >
      {children}
      {selected && tools && tools(path)}
    </div>
  );
}

/** Move up, move down, copy and remove for one picked part; null when it has none. */
function psMsgToolButtons(msg, sel, onMsg) {
  const v = psMsgGet(msg, sel);
  if (v === undefined) return null;
  const last = sel[sel.length - 1];
  const parent = sel[sel.length - 2];
  const slot = psMsgSlot(sel);
  const list = slot ? psMsgGet(msg, slot.list) || [] : [];
  const removable = sel[0] !== 'content';
  if (!slot && !removable) return null;
  const remove = () => {
    if (last === 'button' && parent !== 'buttons') {
      onMsg(psMsgRemove(msg, sel), sel.slice(0, -1));
      return;
    }
    onMsg(psMsgRemove(msg, sel), sel.length > 2 ? sel.slice(0, -2) : null);
  };
  const stop = fn => e => { e.stopPropagation(); fn(); };
  return [
    slot && <button key="up" type="button" className="ps-iconbtn" title="Move up" aria-label="Move up" disabled={slot.index === 0} onClick={stop(() => { const [m, p] = psMsgMove(msg, sel, -1); onMsg(m, p); })}><PsIcon name="up" size={13} /></button>,
    slot && <button key="down" type="button" className="ps-iconbtn" title="Move down" aria-label="Move down" disabled={slot.index >= list.length - 1} onClick={stop(() => { const [m, p] = psMsgMove(msg, sel, 1); onMsg(m, p); })}><PsIcon name="down" size={13} /></button>,
    slot && <button key="copy" type="button" className="ps-iconbtn" title="Copy it" aria-label="Copy it" onClick={stop(() => onMsg(psMsgInsert(msg, slot.list, slot.index + 1, psClone(v)), [...slot.list, slot.index + 1]))}><PsIcon name="copy" size={13} /></button>,
    removable && <button key="remove" type="button" className="ps-iconbtn" title="Remove it" aria-label="Remove it" onClick={stop(remove)}><PsIcon name="trash" size={13} /></button>,
  ].filter(Boolean);
}

function PsMsgText({ value, onChange, tokens, editing, multiline = true, placeholder, className = 'ps-mtext' }) {
  if (editing && onChange) {
    return <div className="ps-inplace" onClick={e => e.stopPropagation()}><PsRichText value={value || ''} onChange={onChange} tokens={tokens} multiline={multiline} placeholder={placeholder} /></div>;
  }
  if (!value) return <div className={className} style={{ color: '#6d717a' }}>{placeholder}</div>;
  return <div className={className} dangerouslySetInnerHTML={{ __html: psMdToHtml(value, t => psSampleHtml(t, tokens), multiline, true) }} />;
}

function psSampleUrl(url, tokens) {
  if (!url) return '';
  return url.replace(PS_TOKEN_RE, (_, t) => psTokenInfo(t, tokens).sample || '');
}

function PsMsgImg({ url, tokens, className, alt }) {
  const src = psSampleUrl(url, tokens);
  if (!/^https:\/\//.test(src)) return <div className={`${className} ps-noimg`}>{url ? 'Picture from a value' : 'No picture link yet'}</div>;
  return <img className={className} src={src} alt={alt || ''} />;
}

function PsMsgButton({ b, path, sel, onSelect }) {
  return (
    <PsMx path={path} sel={sel} onSelect={onSelect} className={`ps-mbtn ${b.style || 'primary'}`} label={`Button ${b.label || ''}`}>
      {b.emoji && <span className="ps-memoji" dangerouslySetInnerHTML={{ __html: psEmojiHtml(b.emoji) }} />}{b.label || 'Button'}{b.style === 'link' ? ' ↗' : ''}
    </PsMx>
  );
}

function PsMsgRow({ row, path, sel, onSelect, tokens }) {
  if (row.listButtons) {
    const lb = row.listButtons;
    const label = psSampleText(lb.label || '', tokens) || 'A record';
    return (
      <PsMx path={path} sel={sel} onSelect={onSelect} className="ps-mrow ps-mbtns" label="Buttons from a saved list">
        {[0, 1].map(j => <span key={j} className={`ps-mbtn ${lb.style || 'primary'}`}>{label}</span>)}
        <span className="ps-help" style={{ margin: 0 }}>one per record of {lb.collection || 'a list'}</span>
      </PsMx>
    );
  }
  if (row.menu) {
    return (
      <PsMx path={path} sel={sel} onSelect={onSelect} className="ps-mrow" label="Dropdown menu row">
        <PsMx path={[...path, 'menu']} sel={sel} onSelect={onSelect} className="ps-mselect" label="Dropdown menu">
          <span dangerouslySetInnerHTML={{ __html: psMdToHtml(row.menu.placeholder || 'Make a selection', t => psSampleHtml(t, tokens), false, true) }} />
        </PsMx>
      </PsMx>
    );
  }
  return (
    <PsMx path={path} sel={sel} onSelect={onSelect} className="ps-mrow ps-mbtns" label="Row of buttons">
      {(row.buttons || []).map((b, j) => <PsMsgButton key={j} b={b} path={[...path, 'buttons', j]} sel={sel} onSelect={onSelect} />)}
      {(row.buttons || []).length === 0 && <span className="ps-help" style={{ margin: 0 }}>An empty row</span>}
    </PsMx>
  );
}

function PsMsgEmbed({ e, path, sel, onSelect, tokens, edit, onChange }) {
  const on = !!sel && psStartsWith(sel, path) && edit;
  const set = (k, v) => onChange(psMsgSet({}, [], { ...e, [k]: v || undefined }));
  const fields = e.fields || [];
  return (
    <PsMx path={path} sel={sel} onSelect={onSelect} className="ps-embed ps-embed2" style={{ '--ec': psShownColor(e.color, tokens, '#5865F2') }} label="Embed">
      <div className="ps-ebody">
        <div className="ps-emain">
          {(e.author || on) && (
            <div className="ps-eauthor">
              {e.authorIconUrl && <PsMsgImg url={e.authorIconUrl} tokens={tokens} className="ps-eaicon" />}
              <PsMsgText value={e.author} onChange={v => set('author', v)} tokens={tokens} editing={on && psSamePath(sel, path)} multiline={false} placeholder="Author (optional)" className="ps-ea" />
            </div>
          )}
          {(e.title || on) && <PsMsgText value={e.title} onChange={v => set('title', v)} tokens={tokens} editing={on && psSamePath(sel, path)} multiline={false} placeholder="Title (optional)" className={`ps-et${e.url ? ' linked' : ''}`} />}
          {(e.description || on) && <PsMsgText value={e.description} onChange={v => set('description', v)} tokens={tokens} editing={on && psSamePath(sel, path)} placeholder="The embed's main text" />}
          {fields.length > 0 && (
            <div className="ps-efields">
              {fields.map((f, j) => {
                const fp = [...path, 'fields', j];
                const editing = edit && psSamePath(sel, fp);
                const setF = (k, v) => onChange({ ...e, fields: fields.map((x, i) => (i === j ? { ...x, [k]: v } : x)) });
                return (
                  <PsMx key={j} path={fp} sel={sel} onSelect={onSelect} className={`ps-efield${f.inline ? ' inline' : ''}`} label={`Field ${f.name || ''}`}>
                    <PsMsgText value={f.name} onChange={v => setF('name', v)} tokens={tokens} editing={editing} multiline={false} placeholder="Field name" className="ps-efn" />
                    <PsMsgText value={f.value} onChange={v => setF('value', v)} tokens={tokens} editing={editing} placeholder="Field text" />
                  </PsMx>
                );
              })}
            </div>
          )}
        </div>
        {e.thumbnailUrl && <PsMsgImg url={e.thumbnailUrl} tokens={tokens} className="ps-ethumb" />}
      </div>
      {e.imageUrl && <PsMsgImg url={e.imageUrl} tokens={tokens} className="ps-eimage" />}
      {(e.footer || e.timestamp) && (
        <div className="ps-ef">
          {e.footerIconUrl && <PsMsgImg url={e.footerIconUrl} tokens={tokens} className="ps-eficon" />}
          {e.footer && <span dangerouslySetInnerHTML={{ __html: psMdToHtml(e.footer, t => psSampleHtml(t, tokens), false, true) }} />}
          {e.footer && e.timestamp && <span> • </span>}
          {e.timestamp && <span>Today at 12:00</span>}
        </div>
      )}
    </PsMx>
  );
}

function PsMsgParts({ parts, base, sel, onSelect, tokens, edit, onPart, onAdd, inBox }) {
  return (
    <>
      {(parts || []).map((p, i) => {
        const path = [...base, i];
        const editing = edit && psSamePath(sel, path);
        const setText = v => onPart(path, { ...p, content: v });
        let body = null;
        switch (p.type) {
          case 'text':
            body = <PsMx path={path} sel={sel} onSelect={onSelect} className="ps-v2text" label="Text"><PsMsgText value={p.content} onChange={setText} tokens={tokens} editing={editing} placeholder="Write some text" /></PsMx>;
            break;
          case 'section':
            body = (
              <PsMx path={path} sel={sel} onSelect={onSelect} className="ps-v2section" label="Text with an accessory">
                <div className="ps-v2stext"><PsMsgText value={p.content} onChange={setText} tokens={tokens} editing={editing} placeholder="Write some text" /></div>
                {p.button && <PsMsgButton b={p.button} path={[...path, 'button']} sel={sel} onSelect={onSelect} />}
                {!p.button && p.thumbnailUrl && <PsMsgImg url={p.thumbnailUrl} tokens={tokens} className="ps-v2thumb" />}
              </PsMx>
            );
            break;
          case 'separator':
            body = <PsMx path={path} sel={sel} onSelect={onSelect} className={`ps-v2sep${p.large ? ' large' : ''}${p.divider === false ? ' blank' : ''}`} label="Line or space"><hr /></PsMx>;
            break;
          case 'gallery':
            body = (
              <PsMx path={path} sel={sel} onSelect={onSelect} className={`ps-v2gallery n${Math.min((p.images || []).length, 4)}`} label="Pictures">
                {(p.images || []).map((im, k) => <PsMsgImg key={k} url={im.url} tokens={tokens} className="ps-v2img" alt={im.description} />)}
              </PsMx>
            );
            break;
          case 'row':
            body = <PsMsgRow row={p} path={path} sel={sel} onSelect={onSelect} tokens={tokens} />;
            break;
          case 'container':
            body = (
              <PsMx path={path} sel={sel} onSelect={onSelect} className={`ps-v2box${p.spoiler ? ' spoiler' : ''}`} style={{ '--ec': psShownColor(p.color, tokens, '#4e5058') }} label="Box">
                <PsMsgParts parts={p.parts} base={[...path, 'parts']} sel={sel} onSelect={onSelect} tokens={tokens} edit={edit} onPart={onPart} onAdd={onAdd} inBox />
                {edit && <div className="ps-maddrow"><PsPartAdd inBox label="Add to the box" onAdd={type => onAdd([...path, 'parts'], (p.parts || []).length, type)} /></div>}
              </PsMx>
            );
            break;
          default:
            body = null;
        }
        return <React.Fragment key={i}>{body}</React.Fragment>;
      })}
    </>
  );
}

/** The Return and Close buttons the panel system adds under every panel page. */
function PsPanelNav() {
  return (
    <div className="ps-panelnav" title="Added by the panel system">
      <div className="ps-mbtns" style={{ marginTop: 0 }}>
        <span className="ps-mbtn">Return to Panel List</span>
        <span className="ps-mbtn danger">Close</span>
      </div>
      <span className="ps-help" style={{ margin: 0 }}>Added by the panel system</span>
    </div>
  );
}

/** What a Show a list block adds to a panel page, with sample records. */
function PsListPreview({ list, tokens }) {
  const view = list.view === 'compact' ? 'compact' : 'detailed';
  const lines = [1, 2, 3].map(n => (list.item || '').replace(/\{record\.(id|number)\}/g, String(n)));
  const canOpen = !!list.openButton;
  return (
    <div className="ps-lprev" aria-label="Preview of the list">
      {lines.map((line, i) => (
        <div key={i} className="ps-litem">
          <PsMsgText value={line} tokens={tokens} placeholder="Each line" />
          {canOpen && view === 'detailed' && <span className="ps-mbtn secondary">{list.openLabel || 'Open'}</span>}
        </div>
      ))}
      {canOpen && view === 'compact' && <div className="ps-mselect">{(list.openLabel || 'Open')}...</div>}
      <div className="ps-mbtns">
        <span className="ps-mbtn secondary">◀</span><span className="ps-mbtn secondary">Page 1 of 2</span><span className="ps-mbtn secondary">▶</span>
        {canOpen && list.view === 'both' && <span className="ps-mbtn secondary">Switch View</span>}
      </div>
      <span className="ps-help" style={{ margin: 0 }}>Example records. Page buttons come from the panel system's list view.</span>
    </div>
  );
}

function PsMsgView({ block, msg, tokens, sel, onSelect, edit, onMsg, ctx }) {
  const sampleOf = t => psTokenInfo(t, tokens).sample || '';
  const now = new Date();
  const setAt = (path, value) => onMsg(psMsgSet(msg, path, value));
  const addPart = (listPath, index, type) => {
    const part = psNewPart(type, ctx);
    onMsg(psMsgInsert(msg, listPath, index, part), [...listPath, index]);
  };
  const limits = (ctx && ctx.catalog.limits) || {};
  let body;
  if (msg.layout === 'modern') {
    body = (
      <div className="ps-v2">
        <PsMsgParts parts={msg.parts} base={['parts']} sel={sel} onSelect={onSelect} tokens={tokens} edit={edit} onPart={setAt} onAdd={addPart} />
        {(msg.parts || []).length === 0 && <div className="ps-mtext" style={{ color: '#6d717a' }}>The message is empty.</div>}
        {edit && <div className="ps-maddrow"><PsPartAdd onAdd={type => addPart(['parts'], (msg.parts || []).length, type)} /></div>}
      </div>
    );
  } else {
    const rows = msg.rows || [];
    body = (
      <>
        {(msg.content || edit) && (
          <PsMx path={['content']} sel={sel} onSelect={onSelect} className="ps-mcontent" label="Message text">
            <PsMsgText value={msg.content} onChange={v => setAt(['content'], v)} tokens={tokens} editing={edit && psSamePath(sel, ['content'])} placeholder="Text above the embeds (optional)" />
          </PsMx>
        )}
        {!edit && !msg.content && msg.embeds.length === 0 && rows.length === 0 && <div className="ps-mtext" style={{ color: '#6d717a' }}>The message is empty.</div>}
        {msg.embeds.map((e, i) => (
          <PsMsgEmbed key={i} e={e} path={['embeds', i]} sel={sel} onSelect={onSelect} tokens={tokens} edit={edit} onChange={next => setAt(['embeds', i], next)} />
        ))}
        {edit && msg.embeds.length < (limits.embedsMax || 10) && (
          <div className="ps-maddrow">
            <button type="button" className="ps-maddbtn" onClick={e => { e.stopPropagation(); onMsg(psMsgInsert(msg, ['embeds'], msg.embeds.length, { title: 'New embed', description: '', color: '#5865F2' }), ['embeds', msg.embeds.length]); }}><PsIcon name="plus" size={12} />Add an embed</button>
          </div>
        )}
        {rows.map((r, i) => <PsMsgRow key={i} row={r} path={['rows', i]} sel={sel} onSelect={onSelect} tokens={tokens} />)}
        {edit && rows.length < (limits.rowsMax || 5) && (
          <div className="ps-maddrow">
            <button type="button" className="ps-maddbtn" onClick={e => { e.stopPropagation(); const p = psNewPart('row', ctx); delete p.type; onMsg(psMsgInsert(msg, ['rows'], rows.length, p), ['rows', rows.length]); }}><PsIcon name="plus" size={12} />Add a row of buttons</button>
            <button type="button" className="ps-maddbtn" onClick={e => { e.stopPropagation(); const p = psNewPart('menu', ctx); delete p.type; onMsg(psMsgInsert(msg, ['rows'], rows.length, p), ['rows', rows.length]); }}><PsIcon name="plus" size={12} />Add a dropdown menu</button>
            <button type="button" className="ps-maddbtn" onClick={e => { e.stopPropagation(); const p = psNewPart('listrow', ctx); delete p.type; onMsg(psMsgInsert(msg, ['rows'], rows.length, p), ['rows', rows.length]); }}><PsIcon name="plus" size={12} />Add buttons from a list</button>
          </div>
        )}
      </>
    );
  }
  const isPanel = !!(ctx && ctx.panelPage);
  return (
    <div className={`ps-msg${isPanel ? ' panel' : ''}`} aria-label={isPanel ? 'Preview of the panel page' : 'Preview of the message in Discord'} onClick={() => onSelect && edit && onSelect(null)}>
      <div className="ps-avatar" />
      <div className="ps-mbody">
        {isPanel && (
          <div className="ps-panelhead">
            <PsIcon name="page" size={13} /><strong>Panel page{ctx.panelName ? `: ${ctx.panelName}` : ''}</strong>
            <span className="ps-help">{ctx.panelPersistent ? 'Kept as a message the panel updates' : 'Opened from the panel list, seen only by who opens it'}</span>
          </div>
        )}
        <div>
          <span className="ps-mname">{sampleOf('bot.name') || 'Your bot'}</span><span className="ps-app">APP</span>
          <span className="ps-mtime">Today at {now.getHours()}:{String(now.getMinutes()).padStart(2, '0')}</span>
        </div>
        {body}
        {ctx && ctx.panelList && <PsListPreview list={ctx.panelList} tokens={tokens} />}
        {ctx && ctx.panelPage && <PsPanelNav />}
        {block && (block.ephemeral || (ctx && ctx.panelPage && !ctx.panelPersistent)) && <div className="ps-eph">Only you can see this</div>}
      </div>
    </div>
  );
}

// ---- What can be set on the selected piece

function PsUrl({ label, value, onChange, tokens, help }) {
  return (
    <div className="ps-f">
      <span className="ps-flabel">{label}</span>
      <PsRichText multiline={false} value={value || ''} onChange={v => onChange(v || undefined)} tokens={tokens} placeholder="https://..." />
      {help && <div className="ps-help">{help}</div>}
    </div>
  );
}

function PsColorPick({ label, value, onChange, fallback = '#5865F2', allowNone, ctx }) {
  const ok = /^#[0-9a-f]{6}$/i.test(value || '');
  const colorSettings = ((ctx && ctx.plugin && ctx.plugin.settings) || []).filter(d => d.id && d.type === 'color');
  const fromSetting = colorSettings.find(d => value === `{setting.${d.id}}`);
  return (
    <div className="ps-row ps-color">
      {!fromSetting && <input type="color" value={ok ? value : fallback} onChange={e => onChange(e.target.value)} title={label} aria-label={label} />}
      <span className="ps-help" style={{ margin: 0 }}>{label}</span>
      {colorSettings.length > 0 && (
        <select aria-label={`${label} from a setting`} value={fromSetting ? fromSetting.id : ''} onChange={e => onChange(e.target.value ? `{setting.${e.target.value}}` : fallback)}>
          <option value="">This colour</option>
          {colorSettings.map(d => <option key={d.id} value={d.id}>The server's "{d.label || d.id}"</option>)}
        </select>
      )}
      {allowNone && (ok || fromSetting) && <button type="button" className="ps-link" onClick={() => onChange(undefined)}>No color</button>}
    </div>
  );
}

function PsEmbedProps({ e, onChange, ctx }) {
  const set = (k, v) => onChange({ ...e, [k]: v === '' ? undefined : v });
  const fields = e.fields || [];
  const max = (ctx.catalog.limits && ctx.catalog.limits.embedFieldsMax) || 25;
  return (
    <>
      <div className="ps-desc">Click the title, text or author in the preview to write them there.</div>
      <PsColorPick label="Side color" value={e.color} onChange={v => set('color', v)} ctx={ctx} />
      <PsUrl label="Link on the title" value={e.url} onChange={v => set('url', v)} tokens={ctx.tokens} />
      <PsUrl label="Author picture" value={e.authorIconUrl} onChange={v => set('authorIconUrl', v)} tokens={ctx.tokens} help="Shown beside the author line. Try the User picture value." />
      <PsUrl label="Link on the author" value={e.authorUrl} onChange={v => set('authorUrl', v)} tokens={ctx.tokens} />
      <PsUrl label="Small picture, top right" value={e.thumbnailUrl} onChange={v => set('thumbnailUrl', v)} tokens={ctx.tokens} />
      <PsUrl label="Large picture" value={e.imageUrl} onChange={v => set('imageUrl', v)} tokens={ctx.tokens} />
      <div className="ps-f"><span className="ps-flabel">Footer</span><PsRichText multiline={false} value={e.footer || ''} tokens={ctx.tokens} onChange={v => set('footer', v)} /></div>
      <PsUrl label="Footer picture" value={e.footerIconUrl} onChange={v => set('footerIconUrl', v)} tokens={ctx.tokens} />
      <div className="ps-f"><label className="ps-switch"><input type="checkbox" checked={!!e.timestamp} onChange={ev => set('timestamp', ev.target.checked || undefined)} />Show when it was sent, beside the footer</label></div>
      <span className="ps-flabel">Fields</span>
      <div className="ps-help" style={{ marginTop: 0, marginBottom: 6 }}>Small titled blocks under the text. Side by side ones sit up to three in a line.</div>
      {fields.length < max && <button type="button" className="btn btn-secondary btn-sm" onClick={() => set('fields', [...fields, { name: 'Field name', value: 'Field text', inline: true }])}>Add a field</button>}
    </>
  );
}

function PsButtonEditor({ b, onChange, ctx }) {
  const hasTrigger = psHasButtonTrigger(ctx, b.buttonId);
  return (
    <>
      <div className="ps-row">
        <PsEmojiInput value={b.emoji} onChange={emoji => onChange({ ...b, emoji })} label="Button emoji" />
        <input type="text" style={{ flex: 1 }} aria-label="Button text" placeholder="Button text" value={b.label || ''} onChange={e => onChange({ ...b, label: e.target.value })} />
        <select aria-label="Button color" value={b.style || 'primary'} onChange={e => onChange({ ...b, style: e.target.value })}>
          {PS_BUTTON_STYLES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
      </div>
      {b.style === 'link'
        ? <input type="text" className="ps-wide" aria-label="Link" placeholder="https://..." value={b.url || ''} onChange={e => onChange({ ...b, url: e.target.value })} />
        : (
          <div>
            <input type="text" className="ps-wide" aria-label="Button name" placeholder="Button name, e.g. claim" value={b.buttonId || ''} onChange={e => onChange({ ...b, buttonId: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-') })} />
            {b.buttonId && !hasTrigger && (
              <div className="ps-help">Nothing happens when it is pressed yet. <button type="button" className="ps-link" onClick={() => ctx.addButtonTrigger(b.buttonId)}>Add what happens when it is pressed</button></div>
            )}
            {b.buttonId && hasTrigger && <div className="ps-help">Pressing it starts the <PsVal>{b.buttonId}</PsVal> {ctx.panelId ? 'panel button' : 'button'} trigger.</div>}
            <div className="ps-flabel" style={{ marginTop: 6 }}>Value it carries (optional)</div>
            <PsRichText value={b.value || ''} onChange={v => onChange({ ...b, value: v || undefined })} tokens={ctx.tokens} multiline={false} placeholder="For example a member's ID" />
            <div className="ps-help">The flow it starts can use this, such as which member the button is about. After values are filled in it must be up to 25 letters, digits or dashes; an ID fits.</div>
          </div>
        )}
    </>
  );
}

function PsListButtonsProps({ row, onChange, ctx }) {
  const lb = row.listButtons;
  const set = next => onChange({ ...row, listButtons: next });
  const hasTrigger = psHasButtonTrigger(ctx, lb.buttonId);
  return (
    <>
      <div className="ps-desc">A button for each record, drawn each time the message is sent. Each button carries its record number, so the flow it starts can find the record.</div>
      <div className="ps-row">
        <input type="text" style={{ flex: 1 }} aria-label="Button name" placeholder="Button name, e.g. join" value={lb.buttonId || ''} onChange={e => set({ ...lb, buttonId: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-') })} />
        <select aria-label="Button color" value={lb.style || 'primary'} onChange={e => set({ ...lb, style: e.target.value })}>
          {PS_BUTTON_STYLES.filter(s => s.value !== 'link').map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
      </div>
      {lb.buttonId && !hasTrigger && (
        <div className="ps-help">Nothing happens when one is pressed yet. <button type="button" className="ps-link" onClick={() => ctx.addButtonTrigger(lb.buttonId)}>Add what happens when one is pressed</button></div>
      )}
      {lb.buttonId && hasTrigger && <div className="ps-help">Pressing one starts the <PsVal>{lb.buttonId}</PsVal> button trigger, with the record in Carried value.</div>}
      <PsListSource value={lb} onChange={v => set({ ...lb, ...v })} ctx={ctx} cap={(ctx.catalog.limits && ctx.catalog.limits.buttonsMax) || 5} gives="a button" />
    </>
  );
}

function PsRowProps({ row, onChange, ctx, onSelect, path }) {
  if (row.listButtons) return <PsListButtonsProps row={row} onChange={onChange} ctx={ctx} />;
  if (row.menu) return <PsMenuEditor value={row.menu} onChange={m => onChange(m ? { ...row, menu: m } : undefined)} ctx={ctx} />;
  const list = row.buttons || [];
  const max = (ctx.catalog.limits && ctx.catalog.limits.buttonsMax) || 5;
  return (
    <>
      <div className="ps-desc">Click a button in the preview to change it.</div>
      {list.map((b, j) => (
        <button key={j} type="button" className="ps-mi" onClick={() => onSelect([...path, 'buttons', j])}>
          <span className={`ps-mbtn ${b.style || 'primary'}`} style={{ flex: 'none' }}>{b.label || 'Button'}</span>
          <span><small>{b.style === 'link' ? 'Opens a link' : b.buttonId ? `Starts ${b.buttonId}` : 'No button name yet'}</small></span>
        </button>
      ))}
      {list.length < max && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
          const id = psNextId('button', ctx.plugin.triggers.filter(t => t.type === 'button').map(t => t.buttonId).concat(list.map(x => x.buttonId)));
          onChange({ ...row, buttons: [...list, { label: 'Click me', style: 'primary', buttonId: id }] });
          onSelect([...path, 'buttons', list.length]);
        }}>Add a button to this row</button>
      )}
      {list.length >= max && <div className="ps-help">A row holds {max} buttons. Add another row for more.</div>}
    </>
  );
}

function PsPartProps({ part, onChange, ctx }) {
  switch (part.type) {
    case 'text':
      return <div className="ps-desc">Write in the preview. Headings, lists, quotes and inserted values all work here.</div>;
    case 'section': {
      const kind = part.button ? 'button' : part.thumbnailUrl !== undefined ? 'picture' : 'none';
      const setKind = k => {
        const { button, thumbnailUrl, ...rest } = part;
        if (k === 'button') onChange({ ...rest, button: button || { label: 'Open', style: 'primary', buttonId: psNextId('button', ctx.plugin.triggers.filter(t => t.type === 'button').map(t => t.buttonId)) } });
        else if (k === 'picture') onChange({ ...rest, thumbnailUrl: thumbnailUrl || '' });
        else onChange(rest);
      };
      return (
        <>
          <div className="ps-desc">Write in the preview. Pick what sits beside the text.</div>
          <div className="ps-seg" role="radiogroup" aria-label="Beside the text">
            {[['button', 'A button'], ['picture', 'A small picture'], ['none', 'Nothing']].map(([k, l]) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{l}</button>
            ))}
          </div>
          {kind === 'button' && <div className="ps-card2" style={{ marginTop: 8 }}><PsButtonEditor b={part.button} onChange={b => onChange({ ...part, button: b })} ctx={ctx} /></div>}
          {kind === 'picture' && <PsUrl label="Picture link" value={part.thumbnailUrl} onChange={v => onChange({ ...part, thumbnailUrl: v || '' })} tokens={ctx.tokens} />}
          {kind === 'none' && <div className="ps-help">With nothing beside it, this is sent as plain text.</div>}
        </>
      );
    }
    case 'separator':
      return (
        <>
          <div className="ps-f"><label className="ps-switch"><input type="checkbox" checked={part.divider !== false} onChange={e => onChange({ ...part, divider: e.target.checked })} />Draw a line</label></div>
          <div className="ps-f"><label className="ps-switch"><input type="checkbox" checked={!!part.large} onChange={e => onChange({ ...part, large: e.target.checked })} />More space</label></div>
        </>
      );
    case 'gallery': {
      const images = part.images || [];
      const setIm = (k, im) => onChange({ ...part, images: images.map((x, j) => (j === k ? im : x)) });
      return (
        <>
          {images.map((im, k) => (
            <div className="ps-card2" key={k}>
              <div className="ps-row">
                <div style={{ flex: 1 }}><PsRichText multiline={false} value={im.url || ''} onChange={v => setIm(k, { ...im, url: v })} tokens={ctx.tokens} placeholder="https://..." /></div>
                <button type="button" className="ps-iconbtn" title="Remove the picture" onClick={() => onChange({ ...part, images: images.filter((_, j) => j !== k) })}><PsIcon name="trash" size={13} /></button>
              </div>
              <input type="text" className="ps-wide" aria-label="Description" placeholder="Description for screen readers (optional)" value={im.description || ''} onChange={e => setIm(k, { ...im, description: e.target.value || undefined })} />
            </div>
          ))}
          {images.length < 10 && <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange({ ...part, images: [...images, { url: '' }] })}>Add a picture</button>}
        </>
      );
    }
    case 'container':
      return (
        <>
          <PsColorPick label="Side color" value={part.color} onChange={v => onChange({ ...part, color: v })} fallback="#4e5058" allowNone ctx={ctx} />
          <div className="ps-f"><label className="ps-switch"><input type="checkbox" checked={!!part.spoiler} onChange={e => onChange({ ...part, spoiler: e.target.checked })} />Hide it until clicked, as a spoiler</label></div>
          <div className="ps-help">Add parts with the button at the bottom of the box. A box cannot hold another box.</div>
        </>
      );
    default:
      return null;
  }
}

function psMsgSelLabel(msg, sel) {
  if (!sel) return 'Message';
  const v = psMsgGet(msg, sel);
  const last = sel[sel.length - 1];
  if (sel[0] === 'content') return 'Message text';
  if (last === 'menu' || (v && v.menu && sel[0] === 'rows')) return 'Dropdown menu';
  if (last === 'button' || sel[sel.length - 2] === 'buttons') return 'Button';
  if (sel[sel.length - 2] === 'fields') return 'Embed field';
  if (sel[0] === 'embeds' && sel.length === 2) return `Embed ${sel[1] + 1}`;
  if (sel[0] === 'rows' && sel.length === 2) return `Row ${sel[1] + 1}`;
  if (v && v.type) return (PS_PART_CHOICES.find(c => c.type === (v.type === 'row' && v.menu ? 'menu' : v.type === 'row' && v.listButtons ? 'listrow' : v.type)) || { label: 'Part' }).label;
  return 'Part';
}

function PsMsgProps({ msg, sel, onMsg, onSelect, ctx }) {
  if (!sel) {
    return (
      <div className="ps-desc">
        {msg.layout === 'modern'
          ? 'Click any part of the preview to change it, or add parts with the Add buttons.'
          : 'Click the text, an embed, a field, a row or a button in the preview to change it.'}
      </div>
    );
  }
  const v = psMsgGet(msg, sel);
  if (v === undefined) return <div className="ps-desc">Click part of the preview to change it.</div>;
  const set = next => onMsg(psMsgSet(msg, sel, next));
  const last = sel[sel.length - 1];
  const parent = sel[sel.length - 2];
  let body = null;
  if (sel[0] === 'content') body = <div className="ps-desc">Write in the preview. This text sits above the embeds.</div>;
  else if (last === 'button' || parent === 'buttons') body = <PsButtonEditor b={v} onChange={set} ctx={ctx} />;
  else if (last === 'menu') body = <PsMenuEditor value={v} onChange={m => (m ? set(m) : onMsg(psMsgRemove(msg, sel.slice(0, -1)), null))} ctx={ctx} />;
  else if (parent === 'fields') {
    body = (
      <>
        <div className="ps-desc">Write the name and text in the preview.</div>
        <div className="ps-f"><label className="ps-switch"><input type="checkbox" checked={!!v.inline} onChange={e => set({ ...v, inline: e.target.checked })} />Side by side with the fields next to it</label></div>
      </>
    );
  } else if (sel[0] === 'embeds' && sel.length === 2) body = <PsEmbedProps e={v} onChange={set} ctx={ctx} />;
  else if (sel[0] === 'rows' && sel.length === 2) body = <PsRowProps row={v} onChange={next => (next ? set(next) : onMsg(psMsgRemove(msg, sel), null))} ctx={ctx} onSelect={onSelect} path={sel} />;
  else if (v.type === 'row') body = <PsRowProps row={v} onChange={next => (next ? set({ type: 'row', ...next }) : onMsg(psMsgRemove(msg, sel), null))} ctx={ctx} onSelect={onSelect} path={sel} />;
  else if (v.type) body = <PsPartProps part={v} onChange={set} ctx={ctx} />;

  return (
    <>
      <div className="ps-mprophead">
        <strong>{psMsgSelLabel(msg, sel)}</strong>
        <span className="ps-mtools">{psMsgToolButtons(msg, sel, onMsg)}</span>
      </div>
      {body}
      {sel.length > 2 && <button type="button" className="ps-link" style={{ marginTop: 10 }} onClick={() => onSelect(parent === 'buttons' || parent === 'fields' || parent === 'parts' ? sel.slice(0, -2) : sel.slice(0, -1))}>Back to what holds it</button>}
    </>
  );
}

function PsMsgMeter({ msg, limits }) {
  const bar = (label, used, max) => (
    <span className={`ps-meter${used > max ? ' over' : used > max * 0.85 ? ' near' : ''}`} key={label}>
      {label} <strong>{used}</strong> of {max}
    </span>
  );
  if (msg.layout === 'modern') {
    return <div className="ps-meters">{bar('Pieces', psPartCount(msg.parts), limits.componentsMax || 40)}{bar('Text', psPartText(msg.parts), limits.partsTextMax || 4000)}</div>;
  }
  return (
    <div className="ps-meters">
      {bar('Embeds', msg.embeds.length, limits.embedsMax || 10)}
      {bar('Rows', msg.rows.length, limits.rowsMax || 5)}
      {bar('Embed text', psEmbedChars(msg.embeds), limits.embedTotalMax || 6000)}
      {bar('Message text', (msg.content || '').length, limits.textMax || 2000)}
    </div>
  );
}

function PsMessageDesigner({ block, onBlock, ctx, issuePrefix, onClose, initialSel }) {
  const [sel, setSel] = useState(initialSel || null);
  const msg = psMsgOf(block);
  const onMsg = (next, nextSel) => {
    onBlock(psMsgOnto(block, next));
    if (nextSel !== undefined) setSel(nextSel);
  };
  useEffect(() => {
    const key = e => { if (e.key === 'Escape' && !document.querySelector('.ps-menu')) onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const issues = issuePrefix ? psMsgIssues(ctx.issues, issuePrefix) : [];
  const switchTo = layout => {
    if (layout === msg.layout) return;
    onMsg(layout === 'modern' ? psToModern(msg) : psToClassic(msg), null);
  };
  const isDM = block.type === 'sendDM';
  const ToolsProvider = psToolsContext().Provider;
  return ReactDOM.createPortal(
    <div className="ps-root ps-designer" role="dialog" aria-modal="true" aria-label="Message designer">
      <div className="ps-dhead">
        <strong>{ctx.panelPage ? 'Panel page designer' : 'Message designer'}</strong>
        <div className="ps-seg" role="radiogroup" aria-label="Layout">
          <button type="button" role="radio" aria-checked={msg.layout === 'classic'} className={msg.layout === 'classic' ? 'on' : ''} onClick={() => switchTo('classic')}>Classic</button>
          <button type="button" role="radio" aria-checked={msg.layout === 'modern'} className={msg.layout === 'modern' ? 'on' : ''} onClick={() => switchTo('modern')}>Modern</button>
        </div>
        <span className="ps-help" style={{ margin: 0, flex: 1 }}>
          {msg.layout === 'modern'
            ? 'Text, pictures, boxes and buttons in any order.'
            : 'Text, up to 10 embeds, and up to 5 rows of buttons or menus.'}
        </span>
        <PsMsgMeter msg={msg} limits={ctx.catalog.limits || {}} />
        <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>Done</button>
      </div>
      <div className="ps-dbody">
        <div className="ps-dstage" onClick={() => setSel(null)}>
          <ToolsProvider value={path => <div className="ps-mxtools" role="toolbar" aria-label="Move or remove it" onClick={e => e.stopPropagation()}><span className="ps-mxname">{psMsgSelLabel(msg, path)}</span>{psMsgToolButtons(msg, path, onMsg)}</div>}>
            <PsMsgView block={block} msg={msg} tokens={ctx.tokens} sel={sel} onSelect={setSel} edit onMsg={onMsg} ctx={ctx} />
          </ToolsProvider>
          {isDM && <div className="ps-help">In a DM only link buttons are sent; buttons that start a trigger and menus are left off.</div>}
          <div className="ps-help">Values show example text. Switching between Classic and Modern carries the text, pictures and buttons across.</div>
        </div>
        <div className="ps-dside">
          <PsMsgProps msg={msg} sel={sel} onMsg={onMsg} onSelect={setSel} ctx={ctx} />
          {issues.length > 0 && (
            <div className="ps-dissues">
              <span className="ps-flabel">To fix in this message</span>
              {issues.map((it, i) => (
                <button key={i} type="button" className={`ps-issue ${it.kind}`} onClick={() => setSel(it.sel.length ? it.sel : null)}>
                  <PsIcon name={it.kind} size={13} /><span>{it.message}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The inspector's view of a message: a preview to click into and a button that opens the designer. */
function PsMessageField({ block, onChange, ctx }) {
  const [open, setOpen] = useState(null);
  const msg = psMsgOf(block);
  const issues = ctx.blockIssuePath ? psMsgIssues(ctx.issues, ctx.blockIssuePath) : [];
  const errors = issues.filter(i => i.kind === 'error').length;
  return (
    <div className="ps-f">
      {msg.layout === 'classic' && (
        <>
          <span className="ps-flabel">Text</span>
          <PsRichText value={msg.content || ''} tokens={ctx.tokens} onChange={v => onChange(psMsgOnto(block, { ...msg, content: v }))} placeholder="What the message says" />
        </>
      )}
      <div className="ps-prevhead">
        <span className="ps-flabel" style={{ margin: 0 }}>Message</span>
        <span className="ps-help" style={{ margin: 0 }}>{psMsgSummary(msg)}</span>
      </div>
      <div className="ps-mclick" title="Open the message designer">
        <PsMsgView block={block} msg={msg} tokens={ctx.tokens} sel={null} onSelect={path => setOpen({ sel: path })} ctx={ctx} />
      </div>
      <div className="ps-row" style={{ marginTop: 8 }}>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => setOpen({ sel: msg.layout === 'classic' ? ['content'] : null })}><PsIcon name="expand" size={14} /> Open the message designer</button>
        {errors > 0 && <span className="ps-help" style={{ margin: 0, color: '#f23f43' }}>{errors} thing{errors === 1 ? '' : 's'} to fix</span>}
      </div>
      <div className="ps-help">Values show example text. Click any part of the preview to edit it there.</div>
      {open && <PsMessageDesigner block={block} onBlock={onChange} ctx={ctx} issuePrefix={ctx.blockIssuePath} initialSel={open.sel} onClose={() => setOpen(null)} />}
    </div>
  );
}

function forEachPsPart(parts, fn) {
  for (const p of parts || []) {
    fn(p);
    if (p.type === 'container') forEachPsPart(p.parts, fn);
  }
}

// ---- Canvas

let psDragging = null;

function psTriggerTitle(trigger, catalog) {
  if (trigger.type === 'slashCommand') return `/${trigger.name || 'command'}`;
  if (trigger.type === 'contextMenu') return `"${trigger.name || 'Unnamed'}" on ${trigger.target === 'user' ? 'members' : 'messages'}`;
  if (trigger.type === 'button') return `Button "${trigger.buttonId || '?'}"`;
  if (trigger.type === 'menu') return `Menu "${trigger.menuId || '?'}"`;
  if (trigger.type === 'form') return `Form "${trigger.title || trigger.formId || '?'}"`;
  if (trigger.type === 'message') return `Message ${trigger.text ? `"${trigger.text}"` : ''}`.trim();
  if (trigger.type === 'panelOpened') return `Panel "${trigger.panelId || '?'}" opened`;
  if (trigger.type === 'timer') return `Planned run "${trigger.timerId || '?'}"`;
  if (trigger.type === 'schedule') return `Every ${trigger.minutes || '?'} minutes`;
  if (trigger.type === 'reaction') return `${trigger.emoji || 'Any'} reaction ${trigger.change === 'removed' ? 'taken away' : 'added'}`;
  if (trigger.type === 'memberUpdate') return `Member ${{ roleAdded: 'gets a role', roleRemoved: 'loses a role', nickname: 'changes nickname' }[trigger.change] || 'changes'}`;
  if (trigger.type === 'panelButton') return `Panel "${trigger.panelId || '?'}", button "${trigger.buttonId || '?'}"`;
  const entry = catalog.triggers.find(t => t.type === trigger.type);
  return entry ? entry.label : trigger.type;
}

function psNewBlock(catalog, type) {
  const entry = catalog.blocks.find(b => b.type === type);
  return { type, ...psClone(entry ? entry.defaults : {}) };
}

function psBlockSummary(block, ctx) {
  const tokens = ctx.tokens;
  const roleName = id => {
    const r = ((ctx.guild && ctx.guild.roles) || []).find(x => x.id === id);
    return r ? `@${r.name}` : id ? <PsInlineValues text={id} tokens={tokens} /> : 'no role picked yet';
  };
  switch (block.type) {
    case 'deleteMessage': return block.target ? <>Deletes <PsInlineValues text={block.target} tokens={tokens} /></> : 'no message picked yet';
    case 'removeButtons': return block.target ? <>Takes the buttons off <PsInlineValues text={block.target} tokens={tokens} /></> : 'no message picked yet';
    case 'reply': case 'sendMessage': case 'sendDM': case 'editMessage': case 'replyToMessage': {
      if ((block.type === 'editMessage' || block.type === 'replyToMessage') && !block.target) return 'no message picked yet';
      const msg = psMsgOf(block);
      if (msg.layout === 'modern') {
        const first = [];
        forEachPsPart(msg.parts, p => { if ((p.type === 'text' || p.type === 'section') && p.content) first.push(p.content); });
        return first.length ? <PsInlineValues text={first[0]} tokens={tokens} /> : psMsgSummary(msg);
      }
      if (msg.content) return <PsInlineValues text={msg.content} tokens={tokens} />;
      if (msg.embeds.length) return <>Embed: <PsInlineValues text={msg.embeds[0].title || msg.embeds[0].description || ''} tokens={tokens} /></>;
      return psMsgSummary(msg);
    }
    case 'addRole': return <>Gives {roleName(block.roleId)}</>;
    case 'removeRole': return <>Takes away {roleName(block.roleId)}</>;
    case 'setVariable': {
      const op = { set: 'set to', add: '+', subtract: '-' }[block.op] || block.op;
      return <>{block.name ? <PsVal>{block.name}</PsVal> : 'pick a saved value'} {op} <PsInlineValues text={block.value || ''} tokens={tokens} /></>;
    }
    case 'setTemp': return <><PsVal>{block.name || 'name'}</PsVal> = <PsInlineValues text={block.value || ''} tokens={tokens} /></>;
    case 'randomChoice': return <><PsVal>{block.name || 'name'}</PsVal>: one of {(block.choices || []).length} choices</>;
    case 'math': {
      const field = ctx.catalog.blocks.find(b => b.type === 'math').fields.find(f => f.key === 'op');
      const op = ((field.choices.find(c => c.value === block.op) || {}).label || block.op).toLowerCase();
      const one = ['round', 'floor', 'ceil', 'abs'].includes(block.op);
      return <><PsVal>{block.name || 'name'}</PsVal> = <PsInlineValues text={block.left || '?'} tokens={tokens} />, {op}{!one && <> <PsInlineValues text={block.right || '?'} tokens={tokens} /></>}</>;
    }
    case 'addText': return <><PsVal>{block.name || 'name'}</PsVal> + <PsInlineValues text={block.value || ''} tokens={tokens} /></>;
    case 'repeat': return <><PsInlineValues text={block.times || '?'} tokens={tokens} /> times</>;
    case 'time': {
      const from = block.from ? <PsInlineValues text={block.from} tokens={tokens} /> : 'now';
      const to = block.to ? <PsInlineValues text={block.to} tokens={tokens} /> : 'now';
      if (block.op === 'between') return <><PsVal>{block.name || 'name'}</PsVal> = from {from} to {to}</>;
      if (block.op === 'read') return <><PsVal>{block.name || 'name'}</PsVal> = {from}</>;
      return <><PsVal>{block.name || 'name'}</PsVal> = {from} {block.op === 'earlier' ? '-' : '+'} <PsInlineValues text={block.amount || '?'} tokens={tokens} /></>;
    }
    case 'planRun': {
      const when = block.when === 'at' ? <>at <PsInlineValues text={block.at || '?'} tokens={tokens} /></> : <>in <PsInlineValues text={block.after || '?'} tokens={tokens} /></>;
      return block.timerId ? <><PsVal>{block.timerId}</PsVal> {when}</> : 'no planned run picked yet';
    }
    case 'cancelRun':
      if (!block.timerId) return 'no planned run picked yet';
      return block.value ? <><PsVal>{block.timerId}</PsVal> carrying <PsInlineValues text={block.value} tokens={tokens} /></> : <>every <PsVal>{block.timerId}</PsVal></>;
    case 'cooldown': return <><PsInlineValues text={block.duration || '?'} tokens={tokens} /> {block.per === 'server' ? 'for the whole server' : 'per member'}</>;
    case 'addRecord': {
      if (!block.collection) return 'no list picked yet';
      const once = (block.unless || []).some(m => m.field);
      return <>Adds to <PsVal>{block.collection}</PsVal>{once && ' unless a record matches'}</>;
    }
    case 'findRecords': case 'countRecords': {
      if (!block.collection) return 'no list picked yet';
      const rules = (block.match || []).filter(m => m.field);
      const opLabel = op => (PS_MATCH_OPS.find(o => o.value === op) || {}).label || op;
      return (
        <>
          {block.type === 'countRecords' ? 'Counts' : block.sort === 'random' ? `Draws ${block.limit || 10} at random from` : `Up to ${block.limit || 10}${block.ties && ['highest', 'lowest'].includes(block.sort) ? ' and ties' : ''} from`} <PsVal>{block.collection}</PsVal>
          {rules.map((m, i) => <React.Fragment key={i}>{i === 0 ? ' where ' : ' and '}<PsVal>{m.field}</PsVal> {opLabel(m.op)} {!['isEmpty', 'isNotEmpty'].includes(m.op) && <PsInlineValues text={m.value || '?'} tokens={tokens} />}</React.Fragment>)}
          {block.type === 'countRecords' && <> as <PsVal>{block.name || 'total'}</PsVal></>}
        </>
      );
    }
    case 'changeRecord': {
      const op = { set: 'set to', add: '+', subtract: '-' }[block.op] || block.op;
      const limited = block.op !== 'set' && (block.max || block.min);
      return block.collection ? (
        <>
          <PsVal>{block.collection}</PsVal> <PsInlineValues text={block.recordId || ''} tokens={tokens} />: {block.field ? <PsVal>{block.field}</PsVal> : 'pick a field'} {op} <PsInlineValues text={block.value || ''} tokens={tokens} />
          {limited && block.max && <>, at most <PsInlineValues text={block.max} tokens={tokens} /></>}
          {limited && block.min && <>, at least <PsInlineValues text={block.min} tokens={tokens} /></>}
        </>
      ) : 'no list picked yet';
    }
    case 'changeRecords': {
      if (!block.collection) return 'no list picked yet';
      const op = { set: 'set to', add: '+', subtract: '-' }[block.op] || block.op;
      const rules = (block.match || []).filter(m => m.field);
      return <>Every <PsVal>{block.collection}</PsVal> record{rules.length ? ' that matches' : ''}: {block.field ? <PsVal>{block.field}</PsVal> : 'pick a field'} {op} <PsInlineValues text={block.value || ''} tokens={tokens} /></>;
    }
    case 'removeRecord': return block.collection ? <>From <PsVal>{block.collection}</PsVal>: <PsInlineValues text={block.recordId || ''} tokens={tokens} /></> : 'no list picked yet';
    case 'if': {
      const field = ctx.catalog.blocks.find(b => b.type === 'if').fields.find(f => f.key === 'op');
      const op = (field.choices.find(c => c.value === block.op) || {}).label || block.op;
      const needsRight = !['isEmpty', 'isNotEmpty'].includes(block.op);
      return <>If <PsInlineValues text={block.left || '?'} tokens={tokens} /> is {op} {needsRight && (block.op === 'hasRole' ? roleName(block.right) : <PsInlineValues text={block.right || '?'} tokens={tokens} />)}</>;
    }
    case 'wait': return `${block.seconds || 0} seconds`;
    case 'log': return <PsInlineValues text={block.text || ''} tokens={tokens} />;
    case 'stop': return 'Nothing after this runs';
    case 'returnForm': return <>Back to the member: <PsInlineValues text={block.problem || ''} tokens={tokens} /></>;
    case 'showForm': {
      const form = ctx.plugin.triggers.find(t => t.type === 'form' && t.formId === block.formId);
      return form ? <>Opens <PsVal>{form.title || form.formId}</PsVal></> : 'no form picked yet';
    }
    case 'showPage': {
      const msg = psMsgOf(block);
      const first = [];
      if (msg.layout === 'modern') forEachPsPart(msg.parts, p => { if ((p.type === 'text' || p.type === 'section') && p.content) first.push(p.content); });
      else if (msg.content) first.push(msg.content);
      return first.length ? <PsInlineValues text={first[0].split('\n')[0]} tokens={tokens} /> : psMsgSummary(msg);
    }
    case 'showList': return block.collection ? <>Records from <PsVal>{block.collection}</PsVal>{block.openButton ? <>, Open presses <PsVal>{block.openButton}</PsVal></> : null}</> : 'no list picked yet';
    case 'notify': return <PsInlineValues text={block.title || block.text || ''} tokens={tokens} />;
    case 'closePanel': return 'Closes the panel';
    case 'openPanel': {
      const panel = (ctx.plugin.panels || []).find(p => p.id === block.panelId);
      return panel ? <>Opens <PsVal>{panel.name || panel.id}</PsVal></> : 'no panel picked yet';
    }
    default: return '';
  }
}

function PsBlockMenu({ catalog, onPick, title }) {
  const [open, setOpen] = useState(false);
  const btn = useRef(null);
  const menu = useRef(null);
  psUseOutsideClose(open, setOpen, btn, menu);
  const groups = [];
  for (const b of catalog.blocks) {
    let g = groups.find(x => x.name === (b.group || 'Other'));
    if (!g) groups.push((g = { name: b.group || 'Other', items: [] }));
    g.items.push(b);
  }
  return (
    <>
      <button type="button" ref={btn} className="ps-plus" title={title || 'Add a block here'} aria-haspopup="menu" aria-expanded={open} onClick={e => { e.stopPropagation(); setOpen(!open); }}><PsIcon name="plus" size={12} /></button>
      <PsPopover anchor={btn} open={open} align="center" menuRef={menu}>
        {groups.map(g => (
          <div key={g.name}>
            <div className="ps-mg">{g.name}</div>
            {g.items.map(b => (
              <button type="button" key={b.type} className="ps-mi" role="menuitem" style={{ '--c': PS_GROUP_COLORS[g.name] || PS_GROUP_COLORS.Other }} onClick={() => { setOpen(false); onPick(b.type); }}>
                <PsIcon name={b.icon} /><span>{b.label}<small>{b.description}</small></span>
              </button>
            ))}
          </div>
        ))}
      </PsPopover>
    </>
  );
}

function PsSlot({ listPath, index, end, ops }) {
  const [over, setOver] = useState(false);
  return (
    <div
      className={`ps-slot${end ? ' end' : ''}${over ? ' over' : ''}`}
      onDragOver={e => { if (psDragging) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={e => { e.preventDefault(); setOver(false); ops.drop(listPath, index); }}
    >
      <PsBlockMenu catalog={ops.catalog} onPick={type => ops.add(listPath, index, type)} />
    </div>
  );
}

function PsBlockList({ blocks, listPath, ops, ctx }) {
  const list = blocks || [];
  if (list.length === 0 && listPath.length > 0) {
    return <PsEmptyDrop listPath={listPath} ops={ops} />;
  }
  return (
    <>
      {list.map((block, i) => (
        <React.Fragment key={i}>
          <PsSlot listPath={listPath} index={i} ops={ops} />
          <PsNode block={block} path={[...listPath, i]} ops={ops} ctx={ctx} />
        </React.Fragment>
      ))}
      <PsSlot listPath={listPath} index={list.length} end ops={ops} />
    </>
  );
}

function PsEmptyDrop({ listPath, ops }) {
  const [over, setOver] = useState(false);
  return (
    <div
      className={`ps-empty${over ? ' over' : ''}`}
      onDragOver={e => { if (psDragging) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={e => { e.preventDefault(); setOver(false); ops.drop(listPath, 0); }}
      style={{ position: 'relative', margin: '8px 0' }}
    >
      Drag a block here, or add one
      <PsBlockMenu catalog={ops.catalog} onPick={type => ops.add(listPath, 0, type)} />
    </div>
  );
}

function PsNode({ block, path, ops, ctx }) {
  const entry = ctx.catalog.blocks.find(b => b.type === block.type) || { label: block.type, group: 'Other' };
  const color = PS_GROUP_COLORS[entry.group] || PS_GROUP_COLORS.Other;
  const selected = ops.isSelected(path);
  const bad = ops.hasIssue(path);
  const [dragging, setDragging] = useState(false);
  return (
    <>
      <div
        className={`ps-node${selected ? ' sel' : ''}${dragging ? ' drag' : ''}${bad ? ' bad' : ''}`}
        style={{ '--c': color }}
        draggable
        tabIndex={0}
        role="button"
        aria-label={`${entry.label} block`}
        onDragStart={e => { psDragging = { kind: 'move', path, flow: ops.flow }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', entry.label); setDragging(true); }}
        onDragEnd={() => { psDragging = null; setDragging(false); }}
        onClick={e => { e.stopPropagation(); ops.select(path); }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ops.select(path); } if (e.key === 'Delete' && e.target === e.currentTarget) ops.remove(path); }}
      >
        <div className="ps-nt"><PsIcon name={entry.icon} />{entry.label}</div>
        <div className="ps-ns">{psBlockSummary(block, ctx)}</div>
        <div className="ps-nact">
          <button type="button" className="ps-iconbtn" title="Duplicate" onClick={e => { e.stopPropagation(); ops.duplicate(path); }}><PsIcon name="copy" size={13} /></button>
          <button type="button" className="ps-iconbtn" title="Delete" onClick={e => { e.stopPropagation(); ops.remove(path); }}><PsIcon name="trash" size={13} /></button>
        </div>
      </div>
      {block.type === 'cooldown' && (
        <>
          <div className="ps-slot" />
          <div className="ps-branches">
            <div className="ps-branch wait">
              <span className="ps-blabel">While waiting</span>
              <PsBlockList blocks={block.else} listPath={[...path, 'else']} ops={ops} ctx={ctx} />
              <span className="ps-bj" />
            </div>
          </div>
        </>
      )}
      {block.type === 'repeat' && (
        <>
          <div className="ps-slot" />
          <div className="ps-branches">
            <div className="ps-branch loop">
              <span className="ps-blabel">Each time</span>
              <PsBlockList blocks={block.then} listPath={[...path, 'then']} ops={ops} ctx={ctx} />
              <span className="ps-bj" />
            </div>
          </div>
        </>
      )}
      {psElseBranch(block) && (
        <>
          <div className="ps-slot" />
          <div className="ps-branches">
            <div className="ps-branch no">
              <span className="ps-blabel">{psElseBranch(block)}</span>
              <PsBlockList blocks={block.else} listPath={[...path, 'else']} ops={ops} ctx={ctx} />
              <span className="ps-bj" />
            </div>
          </div>
        </>
      )}
      {(block.type === 'if' || block.type === 'findRecords') && (
        <>
          <div className="ps-slot" />
          <div className="ps-branches">
            <div className="ps-branch yes">
              <span className="ps-blabel">{block.type === 'if' ? 'Yes' : 'For each record'}</span>
              <PsBlockList blocks={block.then} listPath={[...path, 'then']} ops={ops} ctx={ctx} />
              <span className="ps-bj" />
            </div>
            <div className="ps-branch no">
              <span className="ps-blabel">{block.type === 'if' ? 'No' : 'None found'}</span>
              <PsBlockList blocks={block.else} listPath={[...path, 'else']} ops={ops} ctx={ctx} />
              <span className="ps-bj" />
            </div>
          </div>
        </>
      )}
    </>
  );
}

/** The one extra path Add to a list and Change a record get once they have something to catch. */
function psElseBranch(block) {
  const busy = (block.else || []).length > 0;
  if (block.type === 'addRecord') return busy || (block.unless || []).some(m => m.field) ? 'Already there' : null;
  if (block.type === 'changeRecord') return busy || (block.op !== 'set' && (block.max || block.min)) ? 'Can\'t change' : null;
  return null;
}

function PsPalette({ catalog, plugin, onAdd }) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const groups = [];
  for (const b of catalog.blocks) {
    if (needle && !`${b.label} ${b.description}`.toLowerCase().includes(needle)) continue;
    let g = groups.find(x => x.name === (b.group || 'Other'));
    if (!g) groups.push((g = { name: b.group || 'Other', items: [] }));
    g.items.push(b);
  }
  return (
    <div className="ps-pane ps-pal">
      <input type="search" placeholder="Find a block" value={q} onChange={e => setQ(e.target.value)} />
      <div className="ps-paltip">Drag a block onto the canvas, or click it to add it after the selected block.</div>
      {groups.map(g => (
        <div key={g.name}>
          <div className="ps-palgroup">{g.name}</div>
          {g.items.map(b => (
            <button
              type="button"
              key={b.type}
              className="ps-palitem"
              style={{ '--c': PS_GROUP_COLORS[g.name] || PS_GROUP_COLORS.Other }}
              draggable
              title={b.description}
              onDragStart={e => { psDragging = { kind: 'new', type: b.type }; e.dataTransfer.effectAllowed = 'copy'; e.dataTransfer.setData('text/plain', b.label); }}
              onDragEnd={() => { psDragging = null; }}
              onClick={() => onAdd(b.type)}
            >
              <PsIcon name={b.icon} />{b.label}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

// ---- Inspector

function PsVariables({ variables, onChange }) {
  const list = variables || [];
  const set = (i, v) => onChange(list.map((x, j) => (j === i ? v : x)));
  return (
    <div>
      {list.length === 0 && <div className="ps-help" style={{ marginBottom: 6 }}>Saved values are numbers or text the bot remembers between runs, like a score.</div>}
      {list.map((v, i) => (
        <div className="ps-card2" key={i}>
          <div className="ps-row">
            <input type="text" style={{ flex: 1 }} placeholder="name" value={v.name} onChange={e => set(i, { ...v, name: e.target.value.replace(/[^a-zA-Z0-9_-]/g, '') })} />
            <button type="button" className="ps-iconbtn" title="Remove" onClick={() => onChange(list.filter((_, j) => j !== i))}><PsIcon name="trash" size={13} /></button>
          </div>
          <div className="ps-row">
            <select value={v.scope} onChange={e => set(i, { ...v, scope: e.target.value })}>
              {Object.entries(PS_SCOPE_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
            <span className="ps-help" style={{ margin: 0 }}>starts at</span>
            <input type="text" style={{ width: 80 }} value={v.default ?? ''} onChange={e => set(i, { ...v, default: e.target.value !== '' && !isNaN(Number(e.target.value)) ? Number(e.target.value) : e.target.value })} />
          </div>
        </div>
      ))}
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...list, { name: psNextId('value', list.map(x => x.name)), scope: 'user', default: 0 }])}>Add a saved value</button>
    </div>
  );
}

function PsCollections({ collections, onChange }) {
  const list = collections || [];
  const set = (i, c) => onChange(list.map((x, j) => (j === i ? c : x)));
  return (
    <div>
      {list.length === 0 && <div className="ps-help" style={{ marginBottom: 6 }}>A saved list keeps many records, each with the same fields, like a table: tickets, ideas, warnings. Each server has its own records.</div>}
      {list.map((c, i) => (
        <div className="ps-card2" key={i}>
          <div className="ps-row">
            <PsIcon name="list" size={14} />
            <input type="text" style={{ flex: 1 }} placeholder="list name" value={c.name} onChange={e => set(i, { ...c, name: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })} aria-label="List name" />
            <button type="button" className="ps-iconbtn" title="Remove the list" onClick={() => onChange(list.filter((_, j) => j !== i))}><PsIcon name="trash" size={13} /></button>
          </div>
          {(c.fields || []).map((f, k) => (
            <div className="ps-row" key={k} style={{ paddingLeft: 18 }}>
              <input type="text" style={{ flex: 1 }} placeholder="field name" value={f.name} aria-label="Field name" onChange={e => set(i, { ...c, fields: c.fields.map((x, j) => (j === k ? { ...x, name: e.target.value.replace(/[^a-zA-Z0-9_]/g, '') } : x)) })} />
              <select value={f.type} aria-label="Field type" onChange={e => set(i, { ...c, fields: c.fields.map((x, j) => (j === k ? { ...x, type: e.target.value } : x)) })}>
                {PS_RECORD_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
              <button type="button" className="ps-iconbtn" title="Remove the field" onClick={() => set(i, { ...c, fields: c.fields.filter((_, j) => j !== k) })}><PsIcon name="trash" size={13} /></button>
            </div>
          ))}
          <button type="button" className="ps-link" style={{ paddingLeft: 18 }} onClick={() => set(i, { ...c, fields: [...(c.fields || []), { name: psNextId('field', (c.fields || []).map(f => f.name)).replace(/-/g, '_'), type: 'text' }] })}>Add a field</button>
        </div>
      ))}
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...list, { name: psNextId('list', list.map(x => x.name)), fields: [{ name: 'text', type: 'text' }] }])}>Add a saved list</button>
    </div>
  );
}

function PsSettingDefault({ d, onChange }) {
  const set = v => onChange({ ...d, default: v === '' || v === undefined ? undefined : v });
  switch (d.type) {
    case 'texts':
      return <textarea className="ps-wide" rows={3} aria-label="Starting texts" placeholder="One text per line" value={d.default || ''} onChange={e => set(e.target.value)} />;
    case 'number':
      return (
        <div className="ps-row">
          <input type="number" style={{ width: 80 }} aria-label="Starting number" value={d.default ?? ''} onChange={e => set(e.target.value === '' ? undefined : Number(e.target.value))} />
          <span className="ps-help" style={{ margin: 0 }}>from</span>
          <input type="number" style={{ width: 70 }} aria-label="Lowest" placeholder="any" value={d.min ?? ''} onChange={e => onChange({ ...d, min: e.target.value === '' ? undefined : Number(e.target.value) })} />
          <span className="ps-help" style={{ margin: 0 }}>to</span>
          <input type="number" style={{ width: 70 }} aria-label="Highest" placeholder="any" value={d.max ?? ''} onChange={e => onChange({ ...d, max: e.target.value === '' ? undefined : Number(e.target.value) })} />
        </div>
      );
    case 'toggle':
      return <label className="ps-switch"><input type="checkbox" checked={d.default === true} onChange={e => set(e.target.checked)} />On to start with</label>;
    case 'color':
      return <div className="ps-row ps-color"><input type="color" aria-label="Starting colour" value={/^#[0-9a-f]{6}$/i.test(d.default || '') ? d.default : '#5865F2'} onChange={e => set(e.target.value)} /><span className="ps-help" style={{ margin: 0 }}>to start with</span></div>;
    case 'choice': {
      const options = d.options || [];
      const setOpts = list => onChange({ ...d, options: list, default: list.some(o => o.value === d.default) ? d.default : undefined });
      return (
        <div>
          {options.map((o, k) => (
            <div className="ps-row" key={k}>
              <input type="radio" name={`def-${d.id}`} aria-label="Start with this one" checked={(d.default || (options[0] || {}).value) === o.value} onChange={() => set(o.value)} />
              <input type="text" style={{ flex: 1 }} aria-label="Choice" value={o.label} onChange={e => setOpts(options.map((x, j) => (j === k ? { label: e.target.value, value: e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `choice-${k + 1}` } : x)))} />
              <button type="button" className="ps-iconbtn" title="Remove the choice" onClick={() => setOpts(options.filter((_, j) => j !== k))}><PsIcon name="trash" size={13} /></button>
            </div>
          ))}
          {options.length < 25 && <button type="button" className="ps-link" onClick={() => setOpts([...options, { label: `Choice ${options.length + 1}`, value: `choice-${options.length + 1}` }])}>Add a choice</button>}
        </div>
      );
    }
    case 'role':
    case 'roles':
    case 'channel':
    case 'channels':
      return <div className="ps-help" style={{ marginTop: 0 }}>Role and channel ids differ per server, so each server picks its own.</div>;
    default:
      return <input type="text" className="ps-wide" aria-label="Starting text" value={d.default || ''} onChange={e => set(e.target.value)} />;
  }
}

function PsSettings({ plugin, onChange }) {
  const list = plugin.settings || [];
  const [ids, setIds] = useState({});
  const set = (i, d) => onChange({ ...plugin, settings: list.map((x, j) => (j === i ? d : x)) });
  const add = () => {
    const id = psSettingId('setting', list.map(x => x.id));
    onChange({ ...plugin, settings: [...list, { id, type: 'text', label: 'New setting' }] });
  };
  return (
    <div>
      <div className="ps-help" style={{ marginTop: 0, marginBottom: 6 }}>What each server can change, like a role to give or a colour. Server admins change them in the bot's settings panel, under "{plugin.name || 'this plugin'} Settings". Use them with the Server settings values.</div>
      {list.map((d, i) => (
        <div className="ps-card2 ps-setting" key={i}>
          <div className="ps-row">
            <input type="text" style={{ flex: 1 }} aria-label="Setting name" placeholder="Name shown to server admins" value={d.label} onChange={e => set(i, { ...d, label: e.target.value })} />
            <select aria-label="Setting type" value={d.type} onChange={e => set(i, { id: d.id, label: d.label, description: d.description, group: d.group, type: e.target.value, ...(e.target.value === 'choice' ? { options: [{ label: 'Normal', value: 'normal' }, { label: 'Strict', value: 'strict' }] } : {}) })}>
              {PS_SETTING_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
            <button type="button" className="ps-iconbtn" title="Remove the setting" onClick={() => onChange({ ...plugin, settings: list.filter((_, j) => j !== i) })}><PsIcon name="trash" size={13} /></button>
          </div>
          <div className="ps-row">
            <span className="ps-help" style={{ margin: 0 }}>Value</span>
            <input type="text" style={{ width: 150 }} aria-label="Setting id" value={ids[i] !== undefined ? ids[i] : d.id}
              onChange={e => setIds({ ...ids, [i]: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 16) })}
              onBlur={() => {
                const next = ids[i];
                setIds({ ...ids, [i]: undefined });
                if (next && next !== d.id && !list.some(x => x.id === next)) onChange(psRenameSetting(plugin, d.id, next));
              }} />
            <PsVal>{`{setting.${d.id}}`}</PsVal>
          </div>
          <input type="text" className="ps-wide" aria-label="Help text" placeholder="Help shown under it (optional)" value={d.description || ''} onChange={e => set(i, { ...d, description: e.target.value || undefined })} />
          <input type="text" className="ps-wide" aria-label="Group" placeholder="Group, like Rewards (optional)" value={d.group || ''} onChange={e => set(i, { ...d, group: e.target.value || undefined })} />
          <PsSettingDefault d={d} onChange={v => set(i, v)} />
        </div>
      ))}
      {list.length < 25 && <button type="button" className="btn btn-secondary btn-sm" onClick={add}>Add a setting</button>}
      {list.length > 0 && <PsSettingsPreview plugin={plugin} />}
    </div>
  );
}

/** Roughly how the bot's settings panel shows these to a server admin. */
function PsSettingsPreview({ plugin }) {
  const groups = [];
  for (const d of plugin.settings || []) {
    const g = d.group || 'General';
    let x = groups.find(y => y.name === g);
    if (!x) groups.push((x = { name: g, items: [] }));
    x.items.push(d);
  }
  groups.sort((a, b) => (a.name === 'General' ? -1 : b.name === 'General' ? 1 : 0));
  const shown = d => {
    if (['role', 'roles', 'channel', 'channels'].includes(d.type)) return 'Not set';
    if (d.type === 'toggle') return d.default === true ? 'On' : 'Off';
    if (d.type === 'choice') { const o = (d.options || []).find(x => x.value === (d.default || ((d.options || [])[0] || {}).value)); return o ? o.label : 'Not set'; }
    const v = psSettingSample(d);
    return d.default === undefined || d.default === '' ? 'Not set' : v;
  };
  return (
    <div className="ps-setprev" aria-label="Settings panel preview">
      <div className="ps-flabel" style={{ marginTop: 10 }}>In the server</div>
      <div className="ps-setprev-box">
        <div className="ps-setprev-title">{plugin.name || 'Plugin'} Settings</div>
        {groups.length > 1 && <div className="ps-setprev-tabs">{groups.map((g, i) => <span key={g.name} className={i === 0 ? 'on' : ''}>{g.name}</span>)}</div>}
        {groups[0].items.map(d => (
          <div key={d.id} className="ps-setprev-row">
            <div><strong>{d.label || d.id}</strong><div>{shown(d)}</div></div>
            <span className="ps-setprev-btn">Edit</span>
          </div>
        ))}
        <div className="ps-setprev-actions"><span>Save</span><span>Reset</span></div>
      </div>
    </div>
  );
}

function PsDetails({ plugin, isNew, idTouched, onChange, onIdTouched }) {
  return (
    <div>
      <h3 style={{ '--c': '#b5bac1' }}><PsIcon name="note" />Plugin details</h3>
      <div className="ps-f"><span className="ps-flabel">Name</span><input type="text" className="ps-wide" value={plugin.name} onChange={e => {
        const name = e.target.value;
        const next = { ...plugin, name };
        if (isNew && !idTouched) next.id = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
        onChange(next);
      }} /></div>
      <div className="ps-f">
        <span className="ps-flabel">ID</span>
        <input type="text" className="ps-wide" value={plugin.id} disabled={!isNew} onChange={e => { onIdTouched(); onChange({ ...plugin, id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') }); }} />
        <div className="ps-help">{isNew ? 'Lowercase letters, numbers and dashes. It cannot change after the first save.' : 'The ID cannot change after the first save.'}</div>
      </div>
      <div className="ps-f"><span className="ps-flabel">What it does</span><input type="text" className="ps-wide" value={plugin.description} onChange={e => onChange({ ...plugin, description: e.target.value })} /></div>
      <div className="ps-f"><span className="ps-flabel">Saved values</span><PsVariables variables={plugin.variables} onChange={variables => onChange({ ...plugin, variables })} /></div>
      <div className="ps-f"><span className="ps-flabel">Saved lists</span><PsCollections collections={plugin.collections} onChange={collections => onChange({ ...plugin, collections })} /></div>
      <div className="ps-f"><span className="ps-flabel">Server settings</span><PsSettings plugin={plugin} onChange={onChange} /></div>
    </div>
  );
}

function psIssuesAt(issues, prefix) {
  const hit = it => it.path === prefix || it.path.startsWith(prefix + '.') || it.path.startsWith(prefix + '[');
  return {
    errors: ((issues && issues.errors) || []).filter(hit),
    warnings: ((issues && issues.warnings) || []).filter(hit),
  };
}

function PsFillEditor({ trigger, index, flow, issues, onTrigger, ctx }) {
  const sources = psFillSources(trigger);
  const setFill = (name, source) => {
    const fill = { ...(trigger.fill || {}) };
    if (source) fill[name] = source;
    else delete fill[name];
    onTrigger({ ...trigger, fill: Object.keys(fill).length ? fill : undefined });
  };
  const pick = (input, key, current) => {
    if (!key) return null;
    const found = sources.find(x => x.key === key);
    if (!found) return null;
    const next = psClone(found.source);
    if (current && current.fallback) next.fallback = current.fallback;
    return next;
  };
  return (
    <div>
      {flow.inputs.filter(x => x.name).map(input => {
        const { source, auto } = psFillOf(trigger, input);
        const path = `triggers[${index}].fill.${input.name}`;
        const err = ((issues && issues.errors) || []).find(e => e.path === path);
        const wrn = ((issues && issues.warnings) || []).find(e => e.path === path);
        const type = PS_INPUT_TYPES.find(x => x.value === input.type) || PS_INPUT_TYPES[3];
        const key = psSourceKey(source);
        const label = input.label || input.name;
        const fixes = [];
        if (!source) {
          if (trigger.type === 'slashCommand') {
            fixes.push({ label: `Add a "${input.name}" option`, run: () => onTrigger({ ...trigger, options: [...(trigger.options || []), { name: input.name, description: label, type: PS_INPUT_TO_OPTION[input.type] || 'string', required: true }] }) });
          }
          if (trigger.type === 'button') fixes.push({ label: 'Use the value the button carries', run: () => setFill(input.name, { from: 'carried' }) });
          if (trigger.type === 'timer') fixes.push({ label: 'Use the value the plan carries', run: () => setFill(input.name, { from: 'carried' }) });
          if (input.type === 'user' && trigger.type === 'contextMenu') fixes.push({ label: trigger.target === 'user' ? 'Use the member right-clicked' : 'Use who wrote the message', run: () => setFill(input.name, { from: 'target' }) });
          if (input.type === 'user' && !PS_NO_MEMBER.includes(trigger.type)) fixes.push({ label: `Use ${(PS_ACTOR_LABELS[trigger.type] || 'The person who started it').replace(/^./, c => c.toLowerCase())}`, run: () => setFill(input.name, { from: 'actor' }) });
          if (input.type === 'channel' && !PS_NO_MEMBER.includes(trigger.type) && !PS_MEMBER_EVENTS.includes(trigger.type)) fixes.push({ label: trigger.type === 'timer' ? 'Use the channel it was planned in' : 'Use the channel it happened in', run: () => setFill(input.name, { from: 'here' }) });
          if (trigger.type === 'form' && (trigger.fields || []).length < 5) {
            fixes.push({ label: 'Add a form field for it', run: () => onTrigger({ ...trigger, fields: [...(trigger.fields || []), { id: input.name, label, style: 'short', required: true }] }) });
          }
          if (input.type === 'text' || input.type === 'number' || input.type === 'boolean') fixes.push({ label: 'Write a value', run: () => setFill(input.name, { from: 'value', value: '' }) });
        }
        if (err && source && !auto) fixes.push({ label: 'Clear it', run: () => setFill(input.name, null) });
        return (
          <div key={input.name} className={`ps-fill${err ? ' bad' : !source ? ' missing' : ''}`}>
            <div className="ps-row" style={{ justifyContent: 'space-between' }}>
              <strong style={{ color: '#fff' }}>{label}</strong>
              <span className="ps-badge" style={{ margin: 0 }}>{type.label}</span>
            </div>
            <select className="ps-wide" aria-label={`Where "${label}" comes from`} value={key} onChange={e => setFill(input.name, pick(input, e.target.value, (trigger.fill || {})[input.name]))}>
              <option value="">{auto ? `Option "${input.name}" (same name)` : 'Nothing yet'}</option>
              {sources.map(x => (
                <option key={x.key} value={x.key} disabled={!psFits(x.kind, input.type) && x.key !== key}>
                  {x.label}{psFits(x.kind, input.type) ? '' : ` (not ${type.label.toLowerCase()})`}
                </option>
              ))}
            </select>
            {source && source.from === 'value' && !auto && (
              <div style={{ marginTop: 6 }}>
                <PsRichText value={source.value || ''} onChange={v => setFill(input.name, { ...source, value: v })} tokens={ctx.tokens} multiline={false} placeholder={input.type === 'user' ? 'A mention or an ID' : 'The value'} />
              </div>
            )}
            {source && !auto && (
              <div className="ps-row" style={{ marginTop: 6 }}>
                <span className="ps-help" style={{ margin: 0 }}>If that is empty, use</span>
                <select aria-label={`If "${label}" is empty`} value={psSourceKey(source.fallback)} onChange={e => {
                  const fb = e.target.value ? psClone((sources.find(x => x.key === e.target.value) || {}).source) : undefined;
                  setFill(input.name, { ...source, fallback: fb });
                }}>
                  <option value="">Nothing</option>
                  {sources.filter(x => x.key !== key && x.key !== 'value' && psFits(x.kind, input.type)).map(x => <option key={x.key} value={x.key}>{x.label}</option>)}
                </select>
              </div>
            )}
            {err && <div className="ps-fst err"><PsQuoted text={err.message} /></div>}
            {!err && !source && <div className="ps-fst wrn">{wrn ? <PsQuoted text={wrn.message} /> : 'Nothing fills it yet when this trigger starts the flow.'}</div>}
            {!err && source && <div className="ps-fst ok">{auto ? 'Filled by the option with the same name.' : 'Filled.'}</div>}
            {fixes.length > 0 && <div className="ps-fixes">{fixes.map(f => <button key={f.label} type="button" className="btn btn-secondary btn-sm" onClick={f.run}>{f.label}</button>)}</div>}
          </div>
        );
      })}
    </div>
  );
}

const PS_TOKEN_FIX = /uses \{(option|form|menu|button)\.([A-Za-z0-9_-]+)\}/;

/** Offers to turn a trigger-only value that a shared flow uses into an input every trigger fills. */
function PsTokenFixes({ warnings, flow, plugin, onFlowAndTriggers }) {
  const found = [];
  for (const w of warnings) {
    const m = PS_TOKEN_FIX.exec(w.message);
    if (m && !found.some(x => x.kind === m[1] && x.name === m[2])) found.push({ kind: m[1], name: m[2], message: w.message });
  }
  if (found.length === 0) return null;
  return (
    <div>
      {found.map(f => {
        const inputName = (/^[a-z]/.test(f.name.toLowerCase()) ? f.name.toLowerCase() : `v_${f.name.toLowerCase()}`).replace(/[^a-z0-9_]/g, '_').slice(0, 32);
        const apply = () => {
          const starts = psFlowTriggers(plugin, flow).map(x => x.t);
          let type = 'text';
          if (f.kind === 'option') {
            const o = starts.flatMap(t => t.options || []).find(x => x.name === f.name);
            type = o ? PS_OPTION_TO_INPUT[o.type] || 'text' : 'text';
          }
          const inputs = (flow.inputs || []).some(x => x.name === inputName) ? flow.inputs : [...(flow.inputs || []), { name: inputName, type, label: f.name }];
          const nextFlow = { ...flow, inputs, actions: psMakeInput(flow.actions || [], f.kind, f.name, inputName) };
          const nextTrigger = t => {
            if (t.flow !== flow.id) return t;
            let src = null;
            if (f.kind === 'option' && t.type === 'slashCommand' && (t.options || []).some(o => o.name === f.name) && f.name !== inputName) src = { from: 'option', option: f.name };
            if (f.kind === 'form' && t.type === 'form' && (t.fields || []).some(x => x.id === f.name) && f.name !== inputName) src = { from: 'form', field: f.name };
            if (f.kind === 'menu' && f.name === 'value' && t.type === 'menu') src = { from: 'menu' };
            if (f.kind === 'button' && f.name === 'value' && t.type === 'button') src = { from: 'carried' };
            return src ? { ...t, fill: { ...(t.fill || {}), [inputName]: src } } : t;
          };
          onFlowAndTriggers(nextFlow, nextTrigger);
        };
        return (
          <div key={`${f.kind}.${f.name}`} className="ps-fill missing">
            <div className="ps-fst wrn" style={{ marginTop: 0 }}><PsQuoted text={f.message} /></div>
            <div className="ps-fixes"><button type="button" className="btn btn-secondary btn-sm" onClick={apply}>Make "{f.name}" an input</button></div>
          </div>
        );
      })}
    </div>
  );
}

function PsFlowInputs({ flow, onFlow }) {
  const list = flow.inputs || [];
  const set = (i, x) => onFlow({ ...flow, inputs: list.map((y, j) => (j === i ? x : y)) });
  return (
    <div>
      {list.map((x, i) => (
        <div key={i} className="ps-card2">
          <div className="ps-row">
            <input type="text" style={{ flex: 1 }} aria-label="Input name" placeholder="name, e.g. member" value={x.name || ''} onChange={e => set(i, { ...x, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} />
            <select aria-label="Input type" value={x.type || 'text'} onChange={e => set(i, { ...x, type: e.target.value })}>
              {PS_INPUT_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
            <button type="button" className="ps-iconbtn" title="Remove" onClick={() => onFlow({ ...flow, inputs: list.filter((_, j) => j !== i) })}><PsIcon name="trash" size={13} /></button>
          </div>
          <input type="text" className="ps-wide" aria-label="Input label" placeholder="Label shown in the editor (optional)" value={x.label || ''} onChange={e => set(i, { ...x, label: e.target.value || undefined })} />
        </div>
      ))}
      {list.length < 10 && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => onFlow({ ...flow, inputs: [...list, { name: psNextId('input', list.map(x => x.name)).replace(/-/g, '_'), type: 'user' }] })}>Add an input</button>
      )}
    </div>
  );
}

function PsInspector({ sel, plugin, ctx, issues, onTrigger, onBlock, onFlow, onFlowAndTriggers, onPage, onRemoveTrigger, onRemoveFlow, onRemovePage, onSelect, details }) {
  if (details) return <div className="ps-pane ps-insp">{details}</div>;
  const catalog = ctx.catalog;
  if (sel.kind === 'page') {
    const page = (plugin.pages || [])[sel.page];
    if (!page) return <div className="ps-pane ps-insp"><div className="ps-desc">Pick a page.</div></div>;
    return (
      <div className="ps-pane ps-insp">
        <h3 style={{ '--c': '#8ea1e1' }}><PsIcon name="page" />Page</h3>
        <div className="ps-desc">Pages only sort flows for you. A page can hold one flow or many.</div>
        <div className="ps-flabel">Name</div>
        <input type="text" className="ps-wide" aria-label="Page name" value={page.name || ''} onChange={e => onPage({ ...page, name: e.target.value })} />
        {(plugin.pages || []).length > 1 && <button type="button" className="ps-link" style={{ color: '#f23f43' }} onClick={onRemovePage}>Delete this page and move its flows to the first page</button>}
      </div>
    );
  }
  const flow = (plugin.flows || [])[sel.flow];
  if (!flow) return <div className="ps-pane ps-insp"><div className="ps-desc">Add a flow: pick what starts it, then add blocks under it.</div></div>;
  const starts = psFlowTriggers(plugin, flow);

  if (sel.kind === 'flow') {
    const at = psIssuesAt(issues, `flows[${sel.flow}]`);
    return (
      <div className="ps-pane ps-insp">
        <h3 style={{ '--c': '#8ea1e1' }}><PsIcon name="flow" />Flow</h3>
        <div className="ps-desc">A chain of blocks. Every trigger above it starts the same chain.</div>
        <div className="ps-flabel">Name</div>
        <input type="text" className="ps-wide" aria-label="Flow name" placeholder={psFlowTitle({ ...flow, name: '' }, plugin, catalog)} value={flow.name || ''} onChange={e => onFlow({ ...flow, name: e.target.value })} />
        {(plugin.pages || []).length > 0 && (
          <>
            <div className="ps-flabel">Page</div>
            <select className="ps-wide" aria-label="Page" value={psFlowPage(plugin, flow)} onChange={e => onFlow({ ...flow, page: e.target.value })}>
              {plugin.pages.map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
            </select>
          </>
        )}
        <div className="ps-flabel">Inputs</div>
        <div className="ps-help">Values every trigger of this flow passes in, such as a member. Blocks use them from the Flow inputs group of Insert. A command option with the same name fills one by itself.</div>
        <PsFlowInputs flow={flow} onFlow={onFlow} />
        <div className="ps-flabel">Started by</div>
        {starts.length === 0 && <div className="ps-help">Nothing starts it yet. Use Another trigger on the canvas.</div>}
        {starts.map(({ t, i }) => {
          const n = psIssuesAt(issues, `triggers[${i}]`);
          const count = n.errors.length + n.warnings.length;
          return (
            <button key={t.id} type="button" className="ps-link" style={{ display: 'block' }} onClick={() => onSelect({ kind: 'trigger', flow: sel.flow, trigger: i })}>
              {psTriggerTitle(t, catalog)}{count ? ` (${count} to fix)` : ''}
            </button>
          );
        })}
        {at.errors.concat(at.warnings).filter(x => !/^flows\[\d+\]\.actions\[/.test(x.path)).map((x, j) => (
          <div key={j} className="ps-fill missing"><div className="ps-fst wrn" style={{ marginTop: 0 }}><PsQuoted text={x.message} /></div></div>
        ))}
        <button type="button" className="ps-link" style={{ color: '#f23f43' }} onClick={onRemoveFlow}>Delete this flow, its triggers and its blocks</button>
      </div>
    );
  }

  if (sel.kind === 'trigger') {
    const trigger = plugin.triggers[sel.trigger];
    if (!trigger) return <div className="ps-pane ps-insp"><div className="ps-desc">Click a trigger or a block to change it.</div></div>;
    const entry = catalog.triggers.find(t => t.type === trigger.type) || { label: trigger.type, fields: [] };
    const tctx = { ...ctx, trigger, flow, tokens: psTokens(catalog, plugin, trigger, []) };
    const own = psIssuesAt(issues, `triggers[${sel.trigger}]`);
    return (
      <div className="ps-pane ps-insp">
        <h3 style={{ '--c': PS_GROUP_COLORS.Trigger }}><PsIcon name={entry.icon} />{entry.label}</h3>
        <div className="ps-desc">{entry.description}</div>
        {entry.fields.map(f => <PsField key={f.key} field={f} obj={trigger} onChange={onTrigger} ctx={tctx} />)}
        {trigger.type === 'form' && (
          <>
            <div className="ps-prevhead"><span className="ps-flabel" style={{ margin: 0 }}>Preview</span></div>
            <PsFormPreview form={trigger} tokens={tctx.tokens} />
          </>
        )}
        {PS_ACCESS_TRIGGERS.includes(trigger.type) && <PsAccess value={trigger.access} onChange={access => onTrigger({ ...trigger, access })} ctx={tctx} />}
        {(flow.inputs || []).length > 0 && (
          <>
            <div className="ps-flabel">What it passes in</div>
            <div className="ps-help">Flow "{psFlowTitle(flow, plugin, catalog)}" needs these. Each trigger can fill them its own way.</div>
            <PsFillEditor trigger={trigger} index={sel.trigger} flow={flow} issues={issues} onTrigger={onTrigger} ctx={tctx} />
          </>
        )}
        <PsTokenFixes warnings={own.warnings.filter(w => w.path === `triggers[${sel.trigger}]`)} flow={flow} plugin={plugin} onFlowAndTriggers={onFlowAndTriggers} />
        <button type="button" className="ps-link" style={{ color: '#f23f43' }} onClick={onRemoveTrigger}>{starts.length > 1 ? 'Remove this trigger from the flow' : 'Delete this trigger'}</button>
      </div>
    );
  }

  if (sel.kind !== 'block' || !sel.path) return <div className="ps-pane ps-insp"><div className="ps-desc">Click a trigger or a block to change it.</div></div>;
  const block = psGetBlock(flow.actions || [], sel.path);
  if (!block) return <div className="ps-pane ps-insp"><div className="ps-desc">Click a block to change it.</div></div>;
  const entry = catalog.blocks.find(b => b.type === block.type) || { label: block.type, fields: [], group: 'Other' };
  const isMessage = ['reply', 'sendMessage', 'sendDM', 'editMessage', 'replyToMessage', 'showPage'].includes(block.type);
  const panelId = psFlowPanel(ctx.plugin, flow);
  const panelDef = (ctx.plugin.panels || []).find(p => p.id === panelId);
  let bctx = isMessage ? { ...ctx, issues, blockIssuePath: psBlockIssuePath(sel.flow, sel.path) } : ctx;
  if (block.type === 'showPage') {
    const here = psListAt(flow.actions || [], sel.path.slice(0, -1)) || [];
    const listBlock = here.slice(sel.path[sel.path.length - 1] + 1).find(b => b.type === 'showList');
    bctx = { ...bctx, panelPage: true, panelId, panelName: (panelDef && panelDef.name) || panelId, panelPersistent: !!(panelDef && panelDef.persistent), panelList: listBlock || null, addButtonTrigger: id => ctx.addPanelButtonTrigger(panelId, id) };
  }
  return (
    <div className="ps-pane ps-insp">
      <h3 style={{ '--c': PS_GROUP_COLORS[entry.group] || PS_GROUP_COLORS.Other }}><PsIcon name={entry.icon} />{entry.label}</h3>
      <div className="ps-desc">{entry.description}</div>
      {entry.fields.map(f => <PsField key={f.key} field={f} obj={block} onChange={onBlock} ctx={bctx} />)}
      {block.type === 'showList' && (
        <>
          <div className="ps-prevhead"><span className="ps-flabel" style={{ margin: 0 }}>Preview</span></div>
          <PsListPreview list={block} tokens={ctx.tokens} />
          {block.openButton && !psHasButtonTrigger({ ...ctx, panelId }, block.openButton) && (
            <div className="ps-help">Opening a record does nothing yet. <button type="button" className="ps-link" onClick={() => ctx.addPanelButtonTrigger(panelId, block.openButton)}>Add what happens when one is opened</button></div>
          )}
        </>
      )}
      {['showPage', 'showList', 'notify', 'closePanel'].includes(block.type) && !panelId && <div className="ps-help">This block only works in a flow started by a Panel opened or Panel button pressed trigger.</div>}
      {block.type === 'if' && <div className="ps-help">Put blocks in the Yes and No paths on the canvas.</div>}
      {block.type === 'cooldown' && <div className="ps-help">Put blocks in the While waiting path on the canvas to answer in your own words. <PsVal>Wait left</PsVal> and <PsVal>Ready again</PsVal> are in the Time group of Insert. With nothing there, the member is told when they can use it again.</div>}
      {block.type === 'repeat' && <div className="ps-help">Put blocks in the Each time path on the canvas. Inside it, <PsVal>Time number</PsVal> and <PsVal>Times in all</PsVal> are in the Repeat group of Insert. Use Add to a text there to build one line per time.</div>}
      {block.type === 'findRecords' && <div className="ps-help">Put blocks in the For each record and None found paths on the canvas. Inside the first path, <PsVal>Record number</PsVal>, <PsVal>Place in ranking</PsVal> and the list's fields are in the Saved lists group of Insert.</div>}
      {block.type === 'addRecord' && (block.unless || []).some(m => m.field) && <div className="ps-help">When a record already matches, nothing is added and the Already there path on the canvas runs with that record. The check and the add happen together, so two presses at the same moment add only one.</div>}
      {block.type === 'changeRecord' && block.op !== 'set' && (block.max || block.min) && <div className="ps-help">A change that would go past the limit is left out, and the Can't change path on the canvas runs instead. It also runs when there is no record with that number.</div>}
      {block.type === 'changeRecords' && <div className="ps-help">Every matching record changes in one go. <PsVal>Records found</PsVal> then says how many changed.</div>}
      {block.type === 'showForm' && (() => {
        const form = ctx.plugin.triggers.find(t => t.type === 'form' && t.formId === block.formId);
        return form ? <><div className="ps-prevhead"><span className="ps-flabel" style={{ margin: 0 }}>Preview</span></div><PsFormPreview form={form} tokens={ctx.tokens} /></> : null;
      })()}
    </div>
  );
}

// ---- Issues, runs and JSON

function PsIssues({ result, plugin, catalog, onGo }) {
  if (!result) return null;
  const errors = result.errors || [];
  const warnings = result.warnings || [];
  if (errors.length === 0 && warnings.length === 0) {
    return <div className="ps-issues"><div className="ps-allgood"><PsIcon name="check" />No problems found.</div></div>;
  }
  const row = (it, i, kind) => {
    const place = psIssuePlace(it.path, plugin, catalog);
    return (
      <button type="button" key={kind + i} className={`ps-issue ${kind}`} onClick={() => onGo(it.path)}>
        <PsIcon name={kind === 'err' ? 'error' : 'warning'} size={14} />
        <span>{place ? <strong>{place}: </strong> : null}<PsQuoted text={it.message} /></span>
      </button>
    );
  };
  return (
    <div className="ps-issues">
      {errors.map((e, i) => row(e, i, 'err'))}
      {warnings.map((w, i) => row(w, i, 'wrn'))}
    </div>
  );
}

function PsRuns({ pluginId }) {
  const [runs, setRuns] = useState(null);
  const [unread, setUnread] = useState(null); // why the last read failed
  async function load() {
    try {
      const res = await api.get(`/plugins/${pluginId}/runs`);
      if (res.success === false) throw new Error(res.error || 'no reason given');
      setRuns(res.runs || []);
      setUnread(null);
    } catch (err) {
      setUnread(err.message);
    }
  }
  useEffect(() => { load(); }, [pluginId]);
  return (
    <div className="ps-section">
      <div className="ps-row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>Recent runs</h3>
        <button className="btn btn-secondary btn-sm" onClick={load}>Refresh</button>
      </div>
      <div className="ps-help" style={{ marginBottom: 8 }}>The last runs on this bot process, newest first. Restarting the bot clears them.</div>
      {unread && <ReadFailed text={`The runs could not be read: ${unread}`} onRetry={load} />}
      {runs === null && !unread && <div className="loading">Loading...</div>}
      {runs && runs.length === 0 && !unread && <div className="ps-sub">Nothing has run yet. Try the plugin in your test server.</div>}
      <div className="ps-runs">
        {(runs || []).map((r, i) => (
          <div key={i} className="ps-run">
            <div className="ps-rt1">
              <span className={`ps-dot${r.ok ? '' : ' bad'}`} />
              <strong>{r.ok ? 'Worked' : 'Failed'}</strong>
              <span className="ps-sub">{new Date(r.at).toLocaleString()}</span>
              <span className="ps-badge">{r.triggerId}</span>
              <span className="ps-sub">{r.steps} steps in {r.ms} ms</span>
            </div>
            {r.error && <div style={{ color: '#f3a0a0', marginTop: 4, fontSize: '.88rem' }}><PsQuoted text={r.error} /></div>}
            {r.log && r.log.length > 0 && <ol>{r.log.map((l, j) => <li key={j}>{l}</li>)}</ol>}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---- Editor

const PS_VIEW_KEY = 'pluginStudioCanvas';
const PS_ZOOMS = [0.5, 0.6, 0.75, 0.9, 1, 1.1, 1.25];

/** How the Build canvas is shown: zoom, side panels, full screen. Kept in the browser between visits. */
function psUseCanvasView() {
  const [view, setView] = useState(() => {
    try { return { zoom: 1, palette: true, side: true, full: false, ...JSON.parse(localStorage.getItem(PS_VIEW_KEY) || '{}') }; } catch (e) { return { zoom: 1, palette: true, side: true, full: false }; }
  });
  const set = patch => setView(v => {
    const next = { ...v, ...patch };
    try { localStorage.setItem(PS_VIEW_KEY, JSON.stringify({ ...next, full: false })); } catch (e) { /* private mode */ }
    return next;
  });
  return [view, set];
}

/** Drag on an empty part of the canvas to move around it; a drag of a few pixels does not count as a click. */
function psUseCanvasPan(ref) {
  const pan = useRef(null);
  const moved = useRef(false);
  const onMouseDown = e => {
    if (e.button !== 0 || e.target.closest('.ps-node,button,input,select,textarea,.ps-empty,a,[contenteditable]')) return;
    const el = ref.current;
    if (!el) return;
    pan.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    moved.current = false;
    const move = ev => {
      const p = pan.current;
      if (!p) return;
      const dx = ev.clientX - p.x;
      const dy = ev.clientY - p.y;
      if (!moved.current && Math.abs(dx) + Math.abs(dy) < 5) return;
      moved.current = true;
      el.classList.add('panning');
      el.scrollLeft = p.left - dx;
      el.scrollTop = p.top - dy;
    };
    const up = () => {
      pan.current = null;
      el.classList.remove('panning');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };
  return { onMouseDown, wasDrag: () => { const m = moved.current; moved.current = false; return m; } };
}

function PsCanvasTools({ view, setView, onFit }) {
  const at = PS_ZOOMS.indexOf(view.zoom);
  const step = d => setView({ zoom: PS_ZOOMS[Math.max(0, Math.min(PS_ZOOMS.length - 1, (at < 0 ? 4 : at) + d))] });
  return (
    <div className="ps-ctools" role="toolbar" aria-label="Canvas view">
      <button type="button" className={`ps-iconbtn${view.palette ? ' on' : ''}`} title={view.palette ? 'Hide the block list' : 'Show the block list'} aria-pressed={view.palette} onClick={() => setView({ palette: !view.palette })}><PsIcon name="list" size={14} /></button>
      <button type="button" className={`ps-iconbtn${view.side ? ' on' : ''}`} title={view.side ? 'Hide the side panel' : 'Show the side panel'} aria-pressed={view.side} onClick={() => setView({ side: !view.side })}><PsIcon name="box" size={14} /></button>
      <button type="button" className="ps-iconbtn" title="Zoom out" aria-label="Zoom out" disabled={at === 0} onClick={() => step(-1)}><PsIcon name="down" size={14} /></button>
      <span className="ps-zoom" aria-live="polite">{Math.round(view.zoom * 100)}%</span>
      <button type="button" className="ps-iconbtn" title="Zoom in" aria-label="Zoom in" disabled={at === PS_ZOOMS.length - 1} onClick={() => step(1)}><PsIcon name="up" size={14} /></button>
      <button type="button" className="ps-iconbtn" title="Fit every flow on this page" aria-label="Fit to the screen" onClick={onFit}><PsIcon name="search" size={14} /></button>
      <button type="button" className={`ps-iconbtn${view.full ? ' on' : ''}`} title={view.full ? 'Leave full screen (Esc)' : 'Full screen'} aria-pressed={view.full} onClick={() => setView({ full: !view.full })}><PsIcon name="expand" size={14} /></button>
    </div>
  );
}

function PsFlowColumn({ flow, k, plugin, catalog, sel, ops, ctx, issueKeys, selected, onSelect, onAddTrigger }) {
  const starts = psFlowTriggers(plugin, flow);
  const flowBad = [...issueKeys].some(x => x.startsWith(`f${k}:`));
  return (
    <div className={`ps-flow${selected ? ' sel' : ''}`} data-flow={flow.id} onClick={e => e.stopPropagation()}>
      <button type="button" className="ps-fhead" onClick={() => onSelect({ kind: 'flow', flow: k })} aria-label={`Flow ${psFlowTitle(flow, plugin, catalog)}`}>
        <PsIcon name="flow" size={14} />{psFlowTitle(flow, plugin, catalog)}
        {flowBad && <span className="ps-tw"><PsIcon name="warning" size={13} /></span>}
      </button>
      <div className="ps-starts">
        {starts.map(({ t, i }) => {
          const entry = catalog.triggers.find(x => x.type === t.type) || {};
          const isSel = sel.kind === 'trigger' && sel.trigger === i;
          const bad = issueKeys.has(`t${i}`);
          return (
            <div
              key={t.id}
              className={`ps-node ps-trignode${isSel ? ' sel' : ''}${bad ? ' bad' : ''}`}
              style={{ '--c': PS_GROUP_COLORS.Trigger }}
              role="button"
              tabIndex={0}
              onClick={e => { e.stopPropagation(); onSelect({ kind: 'trigger', flow: k, trigger: i }); }}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect({ kind: 'trigger', flow: k, trigger: i }); } }}
            >
              <div className="ps-nt"><PsIcon name={entry.icon} />When: {entry.label}</div>
              <div className="ps-ns">
                {psTriggerTitle(t, catalog)}{t.type === 'slashCommand' && t.description ? `: ${t.description}` : ''}
                {(t.type === 'slashCommand' || t.type === 'contextMenu') && <span className={`ps-badge ${t.testOnly === false ? 'global' : 'test'}`} style={{ marginLeft: 6 }}>{t.testOnly === false ? 'All servers' : 'Test'}</span>}
              </div>
              {bad && <span className="ps-tw"><PsIcon name="warning" size={13} /></span>}
            </div>
          );
        })}
        <button type="button" className="ps-addtrig" onClick={e => onAddTrigger(e.currentTarget, k)}><PsIcon name="plus" size={13} />{starts.length ? 'Another trigger starts this' : 'Pick what starts this'}</button>
      </div>
      {(flow.inputs || []).some(x => x.name) && (
        <div className="ps-inputs">
          Needs:
          {flow.inputs.filter(x => x.name).map(x => <span key={x.name} className="ps-badge">{x.label || x.name}</span>)}
        </div>
      )}
      <div className="ps-stack" style={{ marginTop: 4 }}>
        <PsBlockList blocks={flow.actions} listPath={[]} ops={ops} ctx={ctx} />
      </div>
    </div>
  );
}

const PS_PENDING_TEXT = 'not confirmed as saved yet; reload in a moment to check';

/** What the editor says to a save answer, and whether the plugin still counts as not saved. */
function psSaveAnswer(res) {
  if (res.success && res.pending) return { toast: `${res.plugin.name} reached the bot and is ${res.message || PS_PENDING_TEXT}`, type: 'warning', dirty: true };
  if (res.success) return { toast: `Saved ${res.plugin.name}`, type: 'success', dirty: false };
  if (res.code === 'no-answer') return { toast: res.error, type: 'warning', dirty: true };
  return { toast: res.error || 'Save failed', type: 'error', dirty: true };
}

/** What the editor says to a delete answer, or to the body of a delete the route refused. */
function psDeleteAnswer(res) {
  if (res.success && res.pending) return { toast: `The delete reached the bot and is ${res.message || PS_PENDING_TEXT}`, type: 'warning' };
  if (res.success) return { toast: 'Plugin deleted. Publish commands to take its slash commands off Discord.', type: 'success' };
  if (res.code === 'no-answer') return { toast: res.error, type: 'warning' };
  return { toast: res.error ? `Delete failed: ${res.error}` : 'Delete failed', type: 'error' };
}

/** The issues the editor opens with: the warnings the bot gave for the stored plugin. */
function psOpenIssues(warnings) {
  return warnings && warnings.length ? { errors: [], warnings } : null;
}

function PsEditor({ initial, isNew, catalog, guild, guildUnread, warnings, onSaved, onDeleted, onClose }) {
  const [plugin, setPlugin] = useState(() => psToFlows(psClone(initial)));
  const [dirty, setDirty] = useState(isNew);
  const [issues, setIssues] = useState(() => psOpenIssues(warnings));
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState('build');
  const [jsonText, setJsonText] = useState('');
  const [sel, setSel] = useState(() => {
    const p = psToFlows(psClone(initial));
    const first = p.triggers.findIndex(t => p.flows[0] && t.flow === p.flows[0].id);
    return p.flows.length ? (first >= 0 ? { kind: 'trigger', flow: 0, trigger: first } : { kind: 'flow', flow: 0 }) : { kind: 'none' };
  });
  const [page, setPage] = useState(() => ((initial.pages || [])[0] || {}).id || null);
  const [showDetails, setShowDetails] = useState(isNew || initial.triggers.length === 0);
  const [idTouched, setIdTouched] = useState(!!initial.id);
  const [adding, setAdding] = useState(null);
  const [canvasView, setCanvasView] = psUseCanvasView();
  const canvasRef = useRef(null);
  const flowsRef = useRef(null);
  const canvasPan = psUseCanvasPan(canvasRef);
  const checkTimer = useRef(null);
  const addBtn = useRef(null);
  const addMenu = useRef(null);
  psUseOutsideClose(!!adding, () => setAdding(null), addBtn, addMenu);

  const flows = plugin.flows || [];
  const pages = plugin.pages || [];
  const flow = flows[sel.flow];
  const starts = psFlowTriggers(plugin, flow);
  const tokens = psFlowTokens(catalog, plugin, flow);
  const currentPage = pages.some(p => p.id === page) ? page : (pages[0] || {}).id || null;
  const shown = flows.map((f, k) => ({ f, k })).filter(x => !currentPage || psFlowPage(plugin, x.f) === currentPage);

  const pendingAdd = useRef(null);
  function update(next) {
    const extra = pendingAdd.current;
    pendingAdd.current = null;
    setPlugin(extra ? extra(next) : next);
    setDirty(true);
  }
  function addWithNext(fn) {
    pendingAdd.current = fn;
    setTimeout(() => {
      if (pendingAdd.current !== fn) return;
      pendingAdd.current = null;
      setPlugin(p => fn(p));
    }, 0);
  }

  useEffect(() => {
    if (!dirty) return undefined;
    clearTimeout(checkTimer.current);
    checkTimer.current = setTimeout(() => { validate(true); }, 700);
    return () => clearTimeout(checkTimer.current);
  }, [plugin]);

  function select(next) {
    setShowDetails(false);
    setSel(next);
    if (!canvasView.side && (next.kind === 'block' || next.kind === 'trigger')) setCanvasView({ side: true });
  }

  function fitCanvas() {
    const box = canvasRef.current;
    const inner = flowsRef.current;
    if (!box || !inner) return;
    const rect = inner.getBoundingClientRect();
    const width = rect.width / (canvasView.zoom || 1);
    const height = rect.height / (canvasView.zoom || 1);
    const want = Math.min((box.clientWidth - 32) / Math.max(width, 1), (box.clientHeight - 40) / Math.max(height, 1));
    const zoom = [...PS_ZOOMS].reverse().find(z => z <= want) || PS_ZOOMS[0];
    setCanvasView({ zoom: Math.min(zoom, 1) });
    box.scrollLeft = 0;
    box.scrollTop = 0;
  }

  useEffect(() => {
    if (!canvasView.full) return undefined;
    const onKey = e => { if (e.key === 'Escape' && !document.querySelector('.ps-modal,.ps-designer,.ps-menu')) setCanvasView({ full: false }); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canvasView.full]);

  function setTrigger(i, next) {
    update({ ...plugin, triggers: plugin.triggers.map((t, j) => (j === i ? next : t)) });
  }

  function setFlow(k, next) {
    update({ ...plugin, flows: flows.map((f, j) => (j === k ? next : f)) });
  }

  function setActionsOf(k, fn) {
    const f = flows[k];
    if (!f) return;
    setFlow(k, { ...f, actions: fn(f.actions || []) });
  }

  const soleTrigger = starts.length === 1 ? starts[0].t : null;

  function newFlowWith(p, trigger, extra) {
    const ids = (p.flows || []).map(f => f.id);
    const base = String(trigger.id).replace(/[^a-z0-9_-]/g, '-').slice(0, 30) || 'flow';
    const id = ids.includes(base) ? psNextId(base, ids) : base;
    const f = { id, name: '', inputs: [], actions: [], ...(currentPage ? { page: currentPage } : {}), ...(extra || {}) };
    return { ...p, flows: [...(p.flows || []), f], triggers: [...p.triggers, { ...trigger, flow: id }] };
  }

  const ctx = {
    catalog, plugin, trigger: soleTrigger, flow, tokens, guild, guildUnread,
    addVariable(name) {
      if ((plugin.variables || []).some(v => v.name === name)) return;
      update({ ...plugin, variables: [...(plugin.variables || []), { name, scope: 'user', default: 0 }] });
    },
    addSetting(type, label) {
      const id = psSettingId(label, (plugin.settings || []).map(d => d.id));
      queueMicrotask(() => {
        setPlugin(p => ({ ...p, settings: [...(p.settings || []), { id, type, label }] }));
        setDirty(true);
      });
      showToast(`Added the "${label}" setting. Change it in Plugin details.`, 'success');
      return id;
    },
    addCollection() {
      const name = psNextId('list', (plugin.collections || []).map(c => c.name));
      queueMicrotask(() => {
        setPlugin(p => ({ ...p, collections: [...(p.collections || []), { name, fields: [{ name: 'text', type: 'text' }] }] }));
        setDirty(true);
      });
      showToast(`Added the "${name}" list. Name it and add its fields in Plugin details.`, 'success');
      return name;
    },
    openDetails() {
      setShowDetails(true);
    },
    newPanelId() {
      return psNextId('panel', (plugin.panels || []).map(x => x.id));
    },
    addPanel(id) {
      queueMicrotask(() => {
        setPlugin(p => ({ ...p, panels: [...(p.panels || []), { id, name: 'New panel', description: '' }] }));
        setDirty(true);
      });
    },
    setPanel(id, next) {
      setPlugin(p => ({ ...p, panels: (p.panels || []).map(x => (x.id === id ? next : x)) }));
      setDirty(true);
    },
    renamePanel(from, to) {
      if ((plugin.panels || []).some(x => x.id === to)) { showToast(`This plugin already has a panel "${to}".`, 'error'); return; }
      setPlugin(p => psRenamePanel(p, from, to));
      setDirty(true);
    },
    removePanel(id) {
      setPlugin(p => ({ ...p, panels: (p.panels || []).filter(x => x.id !== id) }));
      setDirty(true);
    },
    addPanelButtonTrigger(panelId, buttonId) {
      const id = psNextId(`${panelId || 'panel'}-${buttonId}`.slice(0, 40), plugin.triggers.map(t => t.id));
      const entry = catalog.triggers.find(t => t.type === 'panelButton');
      setPlugin(p => newFlowWith(p, { id, type: 'panelButton', ...psClone(entry.defaults), panelId, buttonId }));
      setDirty(true);
      showToast(`Added a flow for the "${buttonId}" panel button. It is next to this one on the canvas.`, 'success');
    },
    addButtonTrigger(buttonId) {
      const id = psNextId(`${buttonId}-btn`.replace(/-btn-btn$/, '-btn'), plugin.triggers.map(t => t.id));
      const entry = catalog.triggers.find(t => t.type === 'button');
      setPlugin(p => newFlowWith(p, { id, type: 'button', ...psClone(entry.defaults), buttonId }));
      setDirty(true);
      showToast(`Added a flow for the "${buttonId}" button. It is next to this one on the canvas.`, 'success');
    },
    addMenuTrigger(menuId) {
      const id = psNextId(`${menuId}-pick`, plugin.triggers.map(t => t.id));
      const entry = catalog.triggers.find(t => t.type === 'menu');
      setPlugin(p => newFlowWith(p, { id, type: 'menu', ...psClone(entry.defaults), menuId }));
      setDirty(true);
      showToast(`Added a flow for the "${menuId}" menu. It is next to this one on the canvas.`, 'success');
    },
    addFormTrigger() {
      const formId = psNextId('form', plugin.triggers.filter(t => t.type === 'form').map(t => t.formId));
      const entry = catalog.triggers.find(t => t.type === 'form');
      const id = psNextId(`${formId}-sent`, plugin.triggers.map(t => t.id));
      addWithNext(p => newFlowWith(p, { id, type: 'form', ...psClone(entry.defaults), formId, title: 'New form' }));
      setDirty(true);
      showToast(`Added the "${formId}" form and a flow for when it is sent. Click its trigger on the canvas to add fields.`, 'success');
      return formId;
    },
    addTimerTrigger() {
      const timerId = psNextId('later', plugin.triggers.filter(t => t.type === 'timer').map(t => t.timerId));
      const entry = catalog.triggers.find(t => t.type === 'timer');
      const id = psNextId(`${timerId}-time`, plugin.triggers.map(t => t.id));
      addWithNext(p => newFlowWith(p, { id, type: 'timer', ...psClone(entry.defaults), timerId }));
      setDirty(true);
      showToast(`Added the "${timerId}" planned run and a flow for when its time comes. It is next to this one on the canvas.`, 'success');
      return timerId;
    },
  };

  const issueKeys = new Set();
  for (const it of [...((issues && issues.errors) || []), ...((issues && issues.warnings) || [])]) {
    const t = psIssueTarget(it.path);
    if (!t) continue;
    if (t.flow !== undefined) issueKeys.add(`f${t.flow}:${t.path.join('.')}`);
    else {
      issueKeys.add(`t${t.trigger}`);
      const f = flows.findIndex(x => x.id === (plugin.triggers[t.trigger] || {}).flow);
      if (f >= 0) issueKeys.add(`f${f}:trigger`);
    }
  }
  const errorKeys = new Set();
  for (const it of (issues && issues.errors) || []) {
    const t = psIssueTarget(it.path);
    if (t && t.flow !== undefined) errorKeys.add(`f${t.flow}:${t.path.join('.')}`);
  }

  function opsFor(k) {
    return {
      catalog,
      flow: k,
      isSelected: path => !showDetails && sel.kind === 'block' && sel.flow === k && psSamePath(sel.path, path),
      hasIssue: path => errorKeys.has(`f${k}:${path.join('.')}`),
      select: path => select({ kind: 'block', flow: k, path }),
      add(listPath, index, type) {
        setActionsOf(k, list => psInsertBlock(list, listPath, index, psNewBlock(catalog, type)));
        select({ kind: 'block', flow: k, path: [...listPath, index] });
      },
      remove(path) {
        setActionsOf(k, list => psRemoveBlock(list, path));
        setSel({ kind: 'flow', flow: k });
      },
      duplicate(path) {
        const list = path.slice(0, -1);
        const index = path[path.length - 1];
        setActionsOf(k, l => psInsertBlock(l, list, index + 1, psClone(psGetBlock(l, path))));
        setSel({ kind: 'block', flow: k, path: [...list, index + 1] });
      },
      drop(listPath, index) {
        const d = psDragging;
        psDragging = null;
        if (!d) return;
        if (d.kind === 'new') { this.add(listPath, index, d.type); return; }
        if (d.flow === undefined || d.flow === k) {
          const moved = psMoveBlock(flows[k].actions || [], d.path, listPath, index);
          if (!moved) return;
          setActionsOf(k, () => moved[0]);
          select({ kind: 'block', flow: k, path: moved[1] });
          return;
        }
        const src = flows[d.flow];
        if (!src) return;
        const block = psGetBlock(src.actions || [], d.path);
        const next = flows.map((f, j) => {
          if (j === d.flow) return { ...f, actions: psRemoveBlock(f.actions || [], d.path) };
          if (j === k) return { ...f, actions: psInsertBlock(f.actions || [], listPath, index, block) };
          return f;
        });
        update({ ...plugin, flows: next });
        select({ kind: 'block', flow: k, path: [...listPath, index] });
      },
    };
  }

  function addFromPalette(type) {
    if (!flow) { showToast('Add a flow first: pick what starts it.', 'warning'); return; }
    const ops = opsFor(sel.flow);
    if (sel.kind === 'block' && sel.path && !showDetails) {
      const list = sel.path.slice(0, -1);
      ops.add(list, sel.path[sel.path.length - 1] + 1, type);
    } else ops.add([], (flow.actions || []).length, type);
  }

  function openAdd(anchor, k) {
    addBtn.current = anchor;
    setAdding(prev => (prev && prev.flow === k ? null : { flow: k }));
  }

  function addTrigger(type) {
    const entry = catalog.triggers.find(t => t.type === type);
    const id = psNextId(type.toLowerCase(), plugin.triggers.map(t => t.id));
    const trigger = { id, type, ...psClone(entry.defaults) };
    let base = plugin;
    if (type === 'panelOpened' || type === 'panelButton') {
      const panels = plugin.panels || [];
      const opened = new Set(plugin.triggers.filter(t => t.type === 'panelOpened').map(t => t.panelId));
      const free = type === 'panelOpened' ? panels.find(x => !opened.has(x.id)) : panels[0];
      if (free) trigger.panelId = free.id;
      else if (type === 'panelOpened' && panels.length < ((catalog.limits || {}).panelsMax || 3)) {
        const pid = psNextId('panel', panels.map(x => x.id));
        base = { ...plugin, panels: [...panels, { id: pid, name: 'New panel', description: '' }] };
        trigger.panelId = pid;
      }
    }
    const k = adding && adding.flow;
    if (k !== null && k !== undefined && flows[k]) {
      update({ ...base, triggers: [...base.triggers, { ...trigger, flow: flows[k].id }] });
      select({ kind: 'trigger', flow: k, trigger: plugin.triggers.length });
    } else {
      update(newFlowWith(base, trigger));
      select({ kind: 'trigger', flow: flows.length, trigger: plugin.triggers.length });
    }
    setAdding(null);
  }

  function addPage() {
    let next = plugin;
    if (pages.length === 0) {
      const first = { id: 'main', name: 'Main' };
      next = { ...next, pages: [first], flows: flows.map(f => ({ ...f, page: 'main' })) };
    }
    const id = psNextId('page', next.pages.map(p => p.id));
    next = { ...next, pages: [...next.pages, { id, name: `Page ${next.pages.length + 1}` }] };
    update(next);
    setPage(id);
    select({ kind: 'page', page: next.pages.length - 1 });
  }

  function goToIssue(path) {
    const pm = /^panels\[(\d+)\]/.exec(path || '');
    if (pm) {
      const panel = (plugin.panels || [])[Number(pm[1])];
      const j = panel ? plugin.triggers.findIndex(t => t.type === 'panelOpened' && t.panelId === panel.id) : -1;
      if (j >= 0) { goToIssue(`triggers[${j}]`); return; }
      setView('build');
      showToast('Add a Panel opened trigger for this panel: it draws the first page.', 'info');
      return;
    }
    const t = psIssueTarget(path);
    setView('build');
    if (!t) { setShowDetails(true); return; }
    let k = t.flow;
    if (k === undefined) k = flows.findIndex(f => f.id === (plugin.triggers[t.trigger] || {}).flow);
    if (k >= 0 && flows[k] && pages.length) setPage(psFlowPage(plugin, flows[k]));
    if (t.flow !== undefined) select(t.path.length ? { kind: 'block', flow: k, path: t.path } : { kind: 'flow', flow: k });
    else select({ kind: 'trigger', flow: k, trigger: t.trigger });
  }

  async function validate(quiet) {
    try {
      const res = await psSend('/validate', { plugin });
      const clean = (res.errors || []).length === 0 && (res.warnings || []).length === 0;
      if (quiet) setIssues(prev => (prev ? (clean ? null : res) : prev));
      else setIssues(res);
    } catch (err) {
      if (!quiet) showToast('Could not check the plugin: ' + err.message, 'error');
    }
  }

  async function save() {
    setBusy(true);
    try {
      const res = await psSend('/save', { plugin, isNew }, 'save');
      const told = psSaveAnswer(res);
      if (res.success) {
        setPlugin(psToFlows(res.plugin));
        setDirty(told.dirty);
        setIssues((res.warnings || []).length ? { errors: [], warnings: res.warnings } : null);
        onSaved(res.plugin, res.unpublished || []);
      } else if (res.code !== 'no-answer') {
        setIssues({ errors: res.errors || [{ path: 'plugin', message: res.error }], warnings: res.warnings || [] });
      }
      showToast(told.toast, told.type);
    } catch (err) {
      showChangeFailure(err, 'the plugin was saved', 'Open Plugin Studio in a new tab to see what is stored.', 'Save failed: ');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!confirm(`Delete the plugin "${plugin.name}"? Its saved values stay on disk.`)) return;
    try {
      const res = await api.delete(`/plugins/${plugin.id}`);
      const told = psDeleteAnswer(res);
      showToast(told.toast, told.type);
      if (res.success) onDeleted(plugin.id, res.unpublished || []);
    } catch (err) {
      if (err.signIn || answerLost(err)) showChangeFailure(err, 'the plugin was deleted', 'Open Plugin Studio in a new tab to see whether it is still listed.');
      else {
        const told = psDeleteAnswer(err.body);
        showToast(told.toast, told.type);
      }
    }
  }

  function exportJson() {
    const blob = new Blob([JSON.stringify(plugin, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${plugin.id || 'plugin'}.plugin.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function applyJson() {
    try {
      const parsed = JSON.parse(jsonText);
      update(psToFlows({ ...parsed, id: isNew ? parsed.id : plugin.id, triggers: parsed.triggers || [] }));
      setSel({ kind: 'none' });
      setView('build');
    } catch (err) {
      showToast('That is not valid JSON: ' + err.message, 'error');
    }
  }

  function close() {
    if (dirty && !confirm('Leave without saving your changes?')) return;
    onClose();
  }

  function removeTrigger() {
    const t = plugin.triggers[sel.trigger];
    if (!t) return;
    const others = plugin.triggers.filter(x => x !== t && x.flow === t.flow).length;
    if (!confirm(others ? 'Remove this trigger? The flow and its blocks stay.' : 'Delete this trigger? Its flow and blocks stay, so you can pick another trigger for them.')) return;
    update({ ...plugin, triggers: plugin.triggers.filter(x => x !== t) });
    setSel({ kind: 'flow', flow: sel.flow });
  }

  function removeFlow() {
    if (!flow || !confirm('Delete this flow, the triggers that start it and all its blocks?')) return;
    update({ ...plugin, flows: flows.filter((_, j) => j !== sel.flow), triggers: plugin.triggers.filter(t => t.flow !== flow.id) });
    setSel({ kind: 'none' });
  }

  function removePage() {
    const p = pages[sel.page];
    if (!p || pages.length < 2) return;
    const rest = pages.filter(x => x !== p);
    update({ ...plugin, pages: rest, flows: flows.map(f => (psFlowPage(plugin, f) === p.id ? { ...f, page: rest[0].id } : f)) });
    setPage(rest[0].id);
    setSel({ kind: 'none' });
  }

  const pageBad = id => [...issueKeys].some(key => {
    const m = /^f(\d+):/.exec(key);
    return m && flows[Number(m[1])] && psFlowPage(plugin, flows[Number(m[1])]) === id;
  });

  return (
    <div className={`ps-root ps-editor${canvasView.full && view === 'build' ? ' ps-full' : ''}`}>
      <div className="ps-bar">
        <button className="btn btn-secondary btn-sm" onClick={close} title="Back to all plugins"><PsIcon name="back" size={14} /></button>
        <input className="ps-name" type="text" value={plugin.name} placeholder="Name your plugin" onChange={e => update({ ...plugin, name: e.target.value })} aria-label="Plugin name" />
        <label className="ps-switch" title="When off, nothing in this plugin runs"><input type="checkbox" checked={plugin.enabled} onChange={e => update({ ...plugin, enabled: e.target.checked })} />{plugin.enabled ? 'On' : 'Off'}</label>
        <span className="ps-seg">
          <button className={view === 'build' ? 'on' : ''} onClick={() => setView('build')}>Build</button>
          {!isNew && <button className={view === 'runs' ? 'on' : ''} onClick={() => setView('runs')}>Runs</button>}
          <button className={view === 'json' ? 'on' : ''} onClick={() => { setJsonText(JSON.stringify(plugin, null, 2)); setView('json'); }}>JSON</button>
        </span>
        <button className="btn btn-secondary btn-sm" onClick={() => setShowDetails(true)}>Details</button>
        <button className="btn btn-secondary btn-sm" onClick={() => validate(false)}>Check</button>
        <button className="btn btn-secondary btn-sm" onClick={exportJson}>Export</button>
        {!isNew && <button className="btn btn-danger btn-sm" onClick={remove}>Delete</button>}
        {dirty && <span className="ps-dirty">Not saved</span>}
        <button className="btn btn-success btn-sm" onClick={save} disabled={busy || !dirty}>{busy ? 'Saving...' : dirty ? 'Save' : 'Saved'}</button>
      </div>

      <PsIssues result={issues} plugin={plugin} catalog={catalog} onGo={goToIssue} />

      {view === 'json' && (
        <div className="ps-section">
          <h3>Plugin JSON (advanced)</h3>
          <div className="ps-help" style={{ marginBottom: 8 }}>The plugin as data. You can edit it here or paste one that someone shared.</div>
          <textarea rows={24} className="ps-wide" style={{ fontFamily: 'monospace' }} value={jsonText} onChange={e => setJsonText(e.target.value)} />
          <div style={{ marginTop: 8 }}><button className="btn btn-primary btn-sm" onClick={applyJson}>Use this JSON</button></div>
        </div>
      )}

      {view === 'runs' && <PsRuns pluginId={plugin.id} />}


      {view === 'build' && (
        <div className={`ps-work${canvasView.palette ? '' : ' nopal'}${canvasView.side || showDetails ? '' : ' noside'}`}>
          {canvasView.palette && <PsPalette catalog={catalog} plugin={plugin} onAdd={addFromPalette} />}
          <div style={{ minWidth: 0 }}>
            <div className="ps-pages" role="tablist" aria-label="Pages">
              {pages.map((p, i) => (
                <button key={p.id} type="button" role="tab" aria-selected={p.id === currentPage} className={`ps-ttab${p.id === currentPage ? ' on' : ''}`}
                  onClick={() => { if (p.id === currentPage) select({ kind: 'page', page: i }); else setPage(p.id); }}>
                  <PsIcon name="page" size={14} />{p.name || p.id}
                  <span className="ps-sub" style={{ fontSize: '.75rem' }}>{flows.filter(f => psFlowPage(plugin, f) === p.id).length}</span>
                  {pageBad(p.id) && <span className="ps-tw"><PsIcon name="warning" size={13} /></span>}
                </button>
              ))}
              <button type="button" className="ps-ttab add" onClick={addPage} title="Pages only sort your flows; they change nothing in Discord"><PsIcon name="plus" size={14} />{pages.length ? 'Add a page' : 'Sort flows into pages'}</button>
              <PsCanvasTools view={{ ...canvasView, side: canvasView.side || showDetails }} setView={patch => { if (patch.side === false) setShowDetails(false); setCanvasView(patch); }} onFit={fitCanvas} />
            </div>
            <div
              className="ps-canvas"
              ref={canvasRef}
              onMouseDown={canvasPan.onMouseDown}
              onWheel={e => {
                if (!e.ctrlKey && !e.metaKey) return;
                e.preventDefault();
                const at = PS_ZOOMS.indexOf(canvasView.zoom);
                const next = PS_ZOOMS[Math.max(0, Math.min(PS_ZOOMS.length - 1, (at < 0 ? 4 : at) + (e.deltaY > 0 ? -1 : 1)))];
                if (next !== canvasView.zoom) setCanvasView({ zoom: next });
              }}
              onClick={() => { if (canvasPan.wasDrag()) return; if (flow) select({ kind: 'flow', flow: sel.flow }); }}
            >
              <div className="ps-flows" ref={flowsRef} data-zoom={canvasView.zoom} style={canvasView.zoom !== 1 ? { zoom: canvasView.zoom } : undefined}>
                {shown.map(({ f, k }) => (
                  <PsFlowColumn
                    key={f.id}
                    flow={f}
                    k={k}
                    plugin={plugin}
                    catalog={catalog}
                    sel={sel}
                    ops={opsFor(k)}
                    ctx={k === sel.flow ? ctx : { ...ctx, flow: f, trigger: (() => { const s = psFlowTriggers(plugin, f); return s.length === 1 ? s[0].t : null; })(), tokens: psFlowTokens(catalog, plugin, f) }}
                    issueKeys={issueKeys}
                    selected={!showDetails && sel.flow === k && sel.kind !== 'page'}
                    onSelect={select}
                    onAddTrigger={openAdd}
                  />
                ))}
                <button type="button" className="ps-newflow" onClick={e => { e.stopPropagation(); openAdd(e.currentTarget, null); }}>
                  <PsIcon name="plus" />
                  <strong style={{ color: '#fff' }}>New flow</strong>
                  <span style={{ fontSize: '.8rem', textAlign: 'center' }}>{flows.length ? 'Pick what starts it' : 'A flow starts with a trigger: a slash command, a message, a new member or a button'}</span>
                </button>
              </div>
              <PsPopover anchor={addBtn} open={!!adding} menuRef={addMenu}>
                <div className="ps-mg">{adding && adding.flow !== null && flows[adding.flow] ? `What else should start "${psFlowTitle(flows[adding.flow], plugin, catalog)}"?` : 'What should start it?'}</div>
                {catalog.triggers.map(t => (
                  <button type="button" key={t.type} className="ps-mi" role="menuitem" style={{ '--c': PS_GROUP_COLORS.Trigger }} onClick={() => addTrigger(t.type)}>
                    <PsIcon name={t.icon} /><span>{t.label}<small>{t.description}</small></span>
                  </button>
                ))}
              </PsPopover>
            </div>
          </div>
          {(canvasView.side || showDetails) && <PsInspector
            sel={sel}
            plugin={plugin}
            ctx={ctx}
            issues={issues}
            details={showDetails ? <PsDetails plugin={plugin} isNew={isNew} idTouched={idTouched} onIdTouched={() => setIdTouched(true)} onChange={update} /> : null}
            onSelect={select}
            onTrigger={next => setTrigger(sel.trigger, next)}
            onBlock={next => setActionsOf(sel.flow, list => psSetBlock(list, sel.path, next))}
            onFlow={next => {
              if (next.id !== flow.id) return;
              setFlow(sel.flow, next);
            }}
            onFlowAndTriggers={(nextFlow, mapTrigger) => update({ ...plugin, flows: flows.map((f, j) => (j === sel.flow ? nextFlow : f)), triggers: plugin.triggers.map(mapTrigger) })}
            onPage={next => update({ ...plugin, pages: pages.map((p, j) => (j === sel.page ? next : p)) })}
            onRemoveTrigger={removeTrigger}
            onRemoveFlow={removeFlow}
            onRemovePage={removePage}
          />}
        </div>
      )}
    </div>
  );
}

// ---- Home

function PsIntentWarnings({ intentNeeds, onRestart, restarting }) {
  const needs = ((intentNeeds && intentNeeds.needs) || []).filter(n => !n.loggedIn);
  if (needs.length === 0) return null;
  const portalUrl = intentNeeds.portalUrl;
  const big = typeof intentNeeds.serverCount === 'number' && intentNeeds.serverCount >= 100;
  return needs.map(n => (
    <div className="ps-warn" key={n.intent} role="alert">
      <PsIcon name="warning" size={20} />
      <div>
        <strong>{n.usedBy.map((u, k) => <React.Fragment key={u}>{k > 0 ? ', ' : ''}<PsVal>{u}</PsVal></React.Fragment>)} {n.usedBy.length === 1 ? 'needs' : 'need'} the <PsVal>{n.label}</PsVal> intent, which the bot does not have yet.</strong> {n.effect}
        <ol>
          {n.portal !== true && (
            <li>
              <PsVal>{n.label}</PsVal> is a privileged intent, so Discord wants you to switch it on yourself. In the Discord Developer Portal, open <strong>Applications</strong>, pick this bot, open the <strong>Bot</strong> page, and under <strong>Privileged Gateway Intents</strong> switch on <PsVal>{n.label} Intent</PsVal>. Then press <strong>Save Changes</strong> at the bottom of the page.{' '}
              {n.portal === false && <span className="ps-todo">It is off right now.</span>}
              {n.portal === null && <span className="ps-sub">The bot could not check whether it is on.</span>}
              {portalUrl && <> <a href={portalUrl} target="_blank" rel="noopener noreferrer">Open this bot's Bot page</a></>}
              <div className="ps-sub" style={{ marginTop: 4 }}>
                {big
                  ? `This bot is in ${intentNeeds.serverCount} servers. Bots in 100 or more servers need Discord's approval for this intent, which you request on that same page; the switch stays off until Discord approves.`
                  : 'Bots in 100 or more servers need Discord\'s approval for this intent first; below that, the switch is all it takes.'}
              </div>
            </li>
          )}
          <li>
            {n.portal === true && <><span className="ps-ok">The Developer Portal already allows it.</span> </>}
            Restart the bot to apply it. Discord only takes a new intent when the bot connects, and on restart the bot asks for everything its modules and plugins need, nothing to edit by hand.{' '}
            <button type="button" className="btn btn-primary btn-sm" onClick={onRestart} disabled={restarting || n.portal === false}>
              {restarting ? 'Restarting...' : 'Restart the bot'}
            </button>
            {n.portal === false && <span className="ps-sub"> Switch it on in the portal first; restarting before that changes nothing.</span>}
          </li>
        </ol>
      </div>
    </div>
  ));
}

function PsTemplateGallery({ templates, onPick, onImport }) {
  const groups = [];
  for (const t of templates) {
    const name = t.group || 'Start';
    let g = groups.find(x => x.name === name);
    if (!g) groups.push((g = { name, items: [] }));
    g.items.push(t);
  }
  const iconFor = t => {
    const trig = (t.plugin.triggers || [])[0];
    return trig ? ({ slashCommand: 'slash', contextMenu: 'pointer', reaction: 'smile', memberLeave: 'userMinus', memberUpdate: 'tag', messageDeleted: 'trash', channelDeleted: 'hash', botStarted: 'power', message: 'message', memberJoin: 'userPlus', button: 'button', menu: 'menu', form: 'form', timer: 'alarm', schedule: 'repeat' }[trig.type] || 'bolt') : 'plus';
  };
  return groups.map(g => (
    <div key={g.name} style={{ marginBottom: 12 }}>
      <div className="ps-palgroup" style={{ marginTop: 0 }}>{g.name === 'Start' ? 'Start from' : g.name}</div>
      {g.name !== 'Start' && <div className="ps-help" style={{ marginBottom: 6 }}>No-code versions of the commands in the Example Commands module, to learn from or change.</div>}
      <div className="ps-gallery">
        {g.items.map(t => (
          <button key={t.key} type="button" className="ps-tcard" onClick={() => onPick(t)}>
            <strong><PsIcon name={t.key === 'blank' ? 'plus' : iconFor(t)} />{t.label}</strong>
            <span>{t.description}</span>
          </button>
        ))}
        {g.name === 'Start' && (
          <button type="button" className="ps-tcard" onClick={onImport}>
            <strong><PsIcon name="copy" />Import</strong>
            <span>Open a plugin someone exported as JSON.</span>
          </button>
        )}
      </div>
    </div>
  ));
}

/** The one line the tab shows when the bot answered but cannot serve plugins: the module is off or the bot is in maintenance. */
function psRefusalText(answer) {
  if (answer && (answer.maintenance || answer.code === 'maintenance')) {
    return 'The bot is in maintenance, so Plugin Studio cannot read or change plugins. Try again once maintenance ends.';
  }
  if (answer && answer.error) return answer.error;
  return 'The bot did not send the Plugin Studio catalog. Check that the plugin-runtime module is installed and turned on, then try again.';
}

function PluginStudioPanel() {
  const [catalog, setCatalog] = useState(null);
  const [plugins, setPlugins] = useState([]);
  const [unpublished, setUnpublished] = useState([]);
  const [intentNeeds, setIntentNeeds] = useState(null);
  const [testGuild, setTestGuild] = useState(true);
  const [guild, setGuild] = useState(null);
  const [guildUnread, setGuildUnread] = useState(null); // why the test server's channels and roles could not be read
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [publishing, setPublishing] = useState(false);
  const [importText, setImportText] = useState(null);
  const [restarting, setRestarting] = useState(false);
  const loadedOnce = useRef(false);

  async function load() {
    try {
      if (!loadedOnce.current) setLoading(true);
      const [cat, list] = await Promise.all([api.get('/plugins/catalog'), api.get('/plugins')]);
      const refused = [cat, list].find(r => !r || r.success === false);
      if (refused !== undefined || !cat.catalog) {
        setError(psRefusalText(refused || cat));
        return;
      }
      setCatalog(cat.catalog);
      setTestGuild(!!cat.testGuild);
      setPlugins(list.plugins || []);
      setUnpublished(list.unpublished || []);
      setIntentNeeds(list.intentNeeds || null);
      setError('');
      loadGuild();
    } catch (err) {
      setError(err.status === 503 && !answerLost(err) && err.body.code !== 'no-answer'
        ? 'Start the bot to build plugins. Plugin Studio talks to the running bot.'
        : err.message);
    } finally {
      setLoading(false);
      loadedOnce.current = true;
    }
  }

  async function loadGuild() {
    try {
      const res = await api.get('/plugins/guild-info');
      if (res.success === false) throw new Error(res.error || 'no reason given');
      setGuild(res.guild || null);
      setGuildUnread(null);
    } catch (err) {
      setGuildUnread(err.message);
    }
  }

  useEffect(() => { load(); }, []);
  useEffect(() => {
    const unsubs = [wsClient.on('bot:startup', () => load()), wsClient.on('bot:shutdown', () => load())];
    return () => unsubs.forEach(u => u && u());
  }, []);

  async function open(id) {
    try {
      const res = await api.get(`/plugins/${id}`);
      if (res.success) setEditing({ plugin: res.plugin, isNew: false, warnings: res.warnings || [] });
      else showToast(res.error || 'Could not open the plugin', 'error');
    } catch (err) {
      showToast('Could not open the plugin: ' + err.message, 'error');
    }
  }

  function startFrom(t) {
    const plugin = psClone(t.plugin);
    const taken = plugins.map(p => p.id);
    if (plugin.id && taken.includes(plugin.id)) {
      plugin.id = psNextId(plugin.id, taken);
      plugin.name = `${plugin.name} (copy)`;
    }
    setEditing({ plugin, isNew: true });
  }

  function startImport() {
    try {
      const parsed = JSON.parse(importText);
      setEditing({ plugin: parsed, isNew: true });
      setImportText(null);
    } catch (err) {
      showToast('That is not valid JSON: ' + err.message, 'error');
    }
  }

  async function publish() {
    setPublishing(true);
    try {
      const res = await api.post('/plugins/publish');
      if (res.success) {
        const parts = [`${res.registered.length} command(s) on Discord`];
        if (res.removed.length) parts.push(`removed ${res.removed.join(', ')}`);
        showToast('Published: ' + parts.join(', '), 'success');
        (res.skipped || []).forEach(s => showToast(s, 'warning'));
      } else showToast(res.error || 'Publish failed', 'error');
      load();
    } catch (err) {
      if (err.body && err.body.code === 'no-answer') showToast(err.message, 'warning');
      else showChangeFailure(err, 'the commands were published', 'Open Plugin Studio in a new tab in a minute and look at Commands on Discord.', 'Publish failed: ');
    } finally {
      setPublishing(false);
    }
  }

  async function restartBot() {
    if (!confirm('Restart the bot now? It is offline for a few seconds.')) return;
    setRestarting(true);
    try {
      const res = await api.post('/bot/restart');
      if (res.success === false) showToast(res.error || 'Restart failed', 'error');
      else showToast('Restarting the bot...', 'success');
    } catch (err) {
      showChangeFailure(err, 'the bot was restarted', "Look at the bot's uptime on the Dashboard: a restart begins it anew.", 'Restart failed: ');
    } finally {
      setRestarting(false);
    }
  }

  if (loading) return <div className="loading">Loading Plugin Studio...</div>;

  // Before the error: a list that can't be read again must not take an open plugin off the page.
  if (editing && catalog) {
    return (
      <div>
        {guildUnread && <ReadFailed text={`The channels and roles of the test server could not be read: ${guildUnread}`} onRetry={loadGuild} />}
        <PsEditor
          key={editing.plugin.id || 'new'}
          initial={editing.plugin}
          warnings={editing.warnings}
          isNew={editing.isNew}
          catalog={catalog}
          guild={guild}
          guildUnread={guildUnread}
          onClose={() => { setEditing(null); load(); }}
          onSaved={(p, changes) => { setEditing({ plugin: p, isNew: false }); setUnpublished(changes); }}
          onDeleted={(id, changes) => { setEditing(null); setUnpublished(changes); load(); }}
        />
      </div>
    );
  }

  if (error) return <div className="ps-root ps-section"><h3>Plugin Studio</h3><ReadFailed text={error} onRetry={load} /></div>;
  if (!catalog) return null;

  const needy = new Set();
  for (const n of (intentNeeds && intentNeeds.needs) || []) {
    if (!n.loggedIn) n.usedBy.forEach(name => needy.add(name));
  }

  return (
    <div className="ps-root">
      <div className="ps-head">
        <div style={{ flex: 1 }}>
          <h2>Plugin Studio</h2>
          <div className="ps-sub">Build bot features from blocks, without code. Plugins run inside the plugin-runtime module on this bot.</div>
        </div>
      </div>

      <PsIntentWarnings intentNeeds={intentNeeds} onRestart={restartBot} restarting={restarting} />
      {!testGuild && (
        <div className="ps-warn">
          <PsIcon name="warning" size={20} />
          <div><strong>No test server is set.</strong> The bot's owner sets GUILD_ID in the bot manager. With it you can try commands in your test server, where they update in seconds.</div>
        </div>
      )}

      <div className="ps-section">
        <div className="ps-row" style={{ justifyContent: 'space-between', marginBottom: 0 }}>
          <div>
            <h3 style={{ marginBottom: 2 }}>Commands on Discord</h3>
            <div className="ps-sub">
              {unpublished.length === 0
                ? 'Discord has every command your plugins define. Block changes work right away, without publishing.'
                : `Changes to publish: ${unpublished.join('; ')}`}
            </div>
          </div>
          <button className={`btn ${unpublished.length ? 'btn-primary' : 'btn-secondary'}`} onClick={publish} disabled={publishing}>
            {publishing ? 'Publishing...' : 'Publish commands'}
          </button>
        </div>
      </div>

      <div className="ps-section">
        <h3>Your plugins</h3>
        {plugins.length === 0 && <div className="ps-sub">No plugins yet. Pick a starting point below.</div>}
        <div className="ps-plist">
          {plugins.map(p => (
            <div className="ps-pitem" key={p.id}>
              <div className="ps-grow">
                <strong>{p.name || p.id}</strong>{' '}
                {!p.enabled && <span className="ps-badge off">Off</span>}
                {needy.has(p.name || p.id) && <span className="ps-badge warnb" title="Needs an intent; see the warning above"><PsIcon name="warning" size={12} />Needs an intent</span>}
                <div className="ps-sub">{p.description}</div>
                <div style={{ marginTop: 4 }}>
                  {(p.commands || []).map(c => {
                    const label = typeof c === 'string' ? `/${c}` : c.label || `/${c.name}`;
                    const testOnly = typeof c === 'string' ? true : c.testOnly !== false;
                    return <span key={label} className={`ps-badge ${testOnly ? 'test' : 'global'}`} title={testOnly ? 'Only in the test server' : 'In every server'}>{label} · {testOnly ? 'Test server' : 'All servers'}</span>;
                  })}
                  <span className="ps-sub" style={{ fontSize: '.8rem' }}>{p.triggers} trigger{p.triggers === 1 ? '' : 's'}</span>
                </div>
              </div>
              <button className="btn btn-secondary btn-sm" onClick={() => open(p.id)}>Open</button>
            </div>
          ))}
        </div>
      </div>

      <div className="ps-section">
        <h3>New plugin</h3>
        <PsTemplateGallery templates={catalog.templates} onPick={startFrom} onImport={() => setImportText('')} />
      </div>

      {importText !== null && (
        <div className="ps-modal" onClick={() => setImportText(null)}>
          <div onClick={e => e.stopPropagation()}>
            <h3>Import a plugin</h3>
            <textarea rows={14} className="ps-wide" style={{ fontFamily: 'monospace' }} placeholder="Paste an exported plugin" value={importText} onChange={e => setImportText(e.target.value)} />
            <div className="ps-row" style={{ marginTop: 8 }}>
              <button className="btn btn-primary btn-sm" onClick={startImport}>Open in the editor</button>
              <button className="btn btn-secondary btn-sm" onClick={() => setImportText(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** The Dev Modules tab: code modules from modulesDev and no-code plugins side by side. */
function PsDevWorkspace() {
  const [tab, setTab] = useState(() => {
    try { return localStorage.getItem('devWorkspaceTab') || 'studio'; } catch (e) { return 'studio'; }
  });
  function pick(next) {
    setTab(next);
    try { localStorage.setItem('devWorkspaceTab', next); } catch (e) { /* private mode */ }
  }
  return (
    <div>
      <div className="ps-devtabs" role="tablist">
        <button role="tab" aria-selected={tab === 'code'} className={tab === 'code' ? 'on' : ''} onClick={() => pick('code')}>Code modules</button>
        <button role="tab" aria-selected={tab === 'studio'} className={tab === 'studio' ? 'on' : ''} onClick={() => pick('studio')}>Plugin Studio</button>
      </div>
      {tab === 'code' ? <DevModulesPanel /> : <PluginStudioPanel />}
    </div>
  );
}
