// Rebuild public/app.js and public/app.css after editing src/ (needs `npm install` once).
import { build } from 'esbuild';

await build({
  entryPoints: ['src/app.jsx'],
  bundle: true,
  minify: true,
  outfile: 'public/app.js',
  format: 'iife',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  target: ['chrome110', 'edge110', 'firefox110', 'safari16'],
  logLevel: 'info',
});
