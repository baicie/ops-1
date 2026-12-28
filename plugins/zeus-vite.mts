// Each native remote resolves compiler and test dependencies in its own web package.
export const nativeRemote = {
  publicDir: false as const,
  envDir: false as const,
  build: {
    target: 'es2022',
    emptyOutDir: false,
    modulePreload: false,
    sourcemap: false,
    rolldownOptions: {
      input: 'src/remoteEntry.tsx',
      // Keep the registry side effect, without a second global for TS exports.
      preserveEntrySignatures: false as const,
      output: {
        format: 'iife' as const,
        entryFileNames: 'remoteEntry.zeus-v1.js',
        codeSplitting: false,
      },
    },
  },
  test: { environment: 'jsdom', include: ['tests/**/*.test.{ts,tsx}'] },
};
