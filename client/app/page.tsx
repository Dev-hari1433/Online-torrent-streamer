'use client';

import App from '../src/App';
import { Providers } from './providers';

export default function HomePage() {
  return (
    <Providers>
      <App />
    </Providers>
  );
}
