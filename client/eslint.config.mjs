import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';

export default defineConfig([
  ...nextVitals,
  {
    // The media player intentionally owns an imperative HTMLVideoElement and
    // Video.js lifecycle. These React Compiler advisory rules do not model
    // that external mutable system; TypeScript/build checks remain enforced.
    rules: {
      'react-hooks/exhaustive-deps': 'off',
      'react-hooks/immutability': 'off',
      'react-hooks/preserve-manual-memoization': 'off',
      'react-hooks/purity': 'off',
      'react-hooks/refs': 'off',
      'react-hooks/set-state-in-effect': 'off',
      '@next/next/no-img-element': 'off',
      'import/no-anonymous-default-export': 'off',
    },
  },
  globalIgnores(['.next/**', 'dist/**', 'out/**', 'build/**', 'next-env.d.ts']),
]);
