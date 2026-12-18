// The four text levels every page shares: title, heading, body, meta. site/overrides/assets/stylesheets/tui.css
// carries the same text between its type-scale markers (tests/web-type-scale.test.ts holds them equal), so the
// docs and the server pages cannot drift. A level differs from the next by colour or weight, not by size alone.
export const typeScale = `
:root{--text-title:22px;--text-heading:18px;--text-body:14px;--text-meta:12px}
h1{font-size:var(--text-title);line-height:1.3;font-weight:700;color:#e6c06a;margin:0 0 10px}
h2,h3{font-size:var(--text-heading);line-height:1.35;font-weight:700;margin:0 0 6px}
h3{color:#e6c06a}
p{font-size:var(--text-body);margin:0 0 10px}
.meta{font-size:var(--text-meta);color:#959083}
`;
