"use client";
import { NeonAuthUIProvider } from '@neondatabase/neon-js/auth/react';

import { authClient } from './lib/auth';
import './globals.css';

const THEME_INIT_SCRIPT = `(function(){try{var m=localStorage.getItem('regrow.theme.mode');var mode=(m==='light'||m==='dark')?m:'dark';var d=document.documentElement;d.dataset.mode=mode;d.classList.toggle('dark',mode==='dark');d.classList.toggle('light',mode==='light');}catch(e){}})();`;

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="es" data-mode="dark" className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="bg-paper text-ink antialiased min-h-screen">
        <NeonAuthUIProvider authClient={authClient}>
          {children}
        </NeonAuthUIProvider>
      </body>
    </html>
  );
}
