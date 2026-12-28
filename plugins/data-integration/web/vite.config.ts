import zeus from '@zeus-js/vite-plugin';
import { defineConfig } from 'vitest/config';
import { nativeRemote } from '../../zeus-vite.mts';

export default defineConfig({ ...nativeRemote, plugins: [zeus()] });
