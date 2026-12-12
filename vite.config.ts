import { defineConfig } from 'vite';

// Served by GitHub Pages at https://neg2sode.github.io/orimono/
//
// The sounds' second source: the same files from jsDelivr, a free mirror of public GitHub
// repositories, pinned to the commit being published (GitHub Actions sets GITHUB_SHA and
// GITHUB_REPOSITORY), so its files always match this build's manifest. Asked only when GitHub
// is slow to deliver a sound. Empty in development: no mirror.
const sha = process.env.GITHUB_SHA, repo = process.env.GITHUB_REPOSITORY;
export default defineConfig({
  base: '/orimono/',
  define: {
    __KIT_MIRROR__: JSON.stringify(sha && repo ? `https://cdn.jsdelivr.net/gh/${repo}@${sha}/public/kit/` : ''),
  },
});
