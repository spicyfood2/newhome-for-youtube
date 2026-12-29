import { defineConfig } from 'wxt';

const isTestHookBuild = process.env.NEWHOME_TEST_HOOK === '1';
const outDir = process.env.NEWHOME_OUT_DIR || (isTestHookBuild ? '.output-e2e' : '.output');

export default defineConfig({
  srcDir: 'src',
  publicDir: 'public',
  outDir,
  vite: () => ({
    define: {
      __NEWHOME_TEST_HOOK__: JSON.stringify(isTestHookBuild),
    },
    build: {
      modulePreload: false,
    },
  }),
  hooks: {
    // WXT builds options_ui from the discovered entrypoint after merging the manifest.
    'build:manifestGenerated'(_wxt, manifest) {
      if (manifest.options_ui) manifest.options_ui.open_in_tab = true;
    },
  },
  manifest: {
    // WXT reads the release version from package.json.
    name: 'NewHome for YouTube',
    short_name: 'NewHome',
    description:
      'Hide repeat recommendations on your homepage, bring videos back and review your feed stats on this device.',
    content_security_policy: {
      extension_pages:
        "default-src 'self'; script-src 'self'; object-src 'none'; connect-src 'none'; img-src 'self' https://i.ytimg.com/vi/; base-uri 'none'; form-action 'none'",
    },
    permissions: ['storage'],
    host_permissions: ['https://www.youtube.com/*'],
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
  },
});
