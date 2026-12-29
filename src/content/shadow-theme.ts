// Follow Home even when YouTube and the system use opposite themes.
export const shadowTheme = `
:host > * {
  color-scheme:light;
  --paper:#fff; --ink:#0f0f0f; --accent:#065fd4; --line:rgba(0,0,0,.1);
  --chip:#f2f2f2; --hover:#e5e5e5; --muted:#606060;
  font-family:"Roboto",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  font-variant-numeric:tabular-nums;
}
:host-context(html[dark]) > * {
  color-scheme:dark;
  --paper:#212121; --ink:#f1f1f1; --accent:#3ea6ff; --line:rgba(255,255,255,.1);
  --chip:#272727; --hover:#3f3f3f; --muted:#aaa;
}
button {font:inherit;font-variant-numeric:tabular-nums;font-weight:600;color:var(--ink);
  background:var(--chip);cursor:pointer;border:0;padding:8px 14px;border-radius:999px;white-space:nowrap}
button:hover {background:var(--hover)}
button:focus-visible {outline:3px solid var(--accent); outline-offset:2px;
  box-shadow:0 0 0 7px var(--paper)}
`;
