import type { Metadata, Viewport } from 'next';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Renovando Sonrisas',
  description: 'Consultorio dental Renovando Sonrisas',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

// Render por petición: la CSP lleva un nonce nuevo en cada respuesta (src/middleware.ts).
export default async function RootLayout({ children }: { children: ReactNode }) {
  await connection();
  return (
    <html lang="es">
      <body>{children}</body>
    </html>
  );
}
