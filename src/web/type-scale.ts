// The four text levels every page shares, title, heading, body and meta, and the header bar: its height, link
// size and phone menu. site/overrides/assets/stylesheets/tui.css carries the same text between its type-scale
// markers (tests/web-type-scale.test.ts holds them equal). A paragraph keeps the size of its page: 14 px on the
// server pages, the theme's own on the docs. A level differs from the next by colour or weight, not by size alone.
// Below 720 px the bar's sections fold into a <details> menu, so it stays one row without a script.
export const typeScale = `
:root{--text-title:22px;--text-heading:18px;--text-body:14px;--text-meta:12px}
h1{font-size:var(--text-title);line-height:1.3;font-weight:700;color:#e6c06a;margin:0 0 10px}
h2,h3{font-size:var(--text-heading);line-height:1.35;font-weight:700;margin:0 0 6px}
h3{color:#e6c06a}
p{margin:0 0 10px}
.meta{font-size:var(--text-meta);color:#959083}
.tui-bar{position:relative;flex-wrap:nowrap;align-items:center;padding-block:0;border-bottom:1px solid #232b23;font-size:var(--text-meta);line-height:22px}
.tui-bar a{min-height:44px;display:inline-flex;align-items:center}
.tui-menu>summary{list-style:none;cursor:pointer;min-width:44px;min-height:44px;display:flex;align-items:center;justify-content:center;color:#9ccf6e;font-size:18px}
.tui-menu>summary::-webkit-details-marker{display:none}
.tui-menu[open]>summary{background:#9ccf6e;color:#0f1110}
.tui-menu>nav{position:absolute;top:100%;left:0;right:0;z-index:5;display:flex;flex-direction:column;background:#0f1110;border:1px solid #232b23;border-top:0}
.tui-menu>nav a{min-height:44px;display:flex;align-items:center;padding:0 12px;border-top:1px solid #232b23}
@media (max-width:719px){.tui-home{margin-right:auto}}
@supports selector(::details-content){@media (min-width:720px){
.tui-menu>summary{display:none}
.tui-menu::details-content{content-visibility:visible;display:contents}
.tui-menu>nav{position:static;flex-direction:row;gap:0 16px;border:0;background:none}
.tui-menu>nav a{padding:0;border:0}
}}
`;
