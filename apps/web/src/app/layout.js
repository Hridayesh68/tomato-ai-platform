import './globals.css';

export const metadata = {
  title: 'Tomato AI Platform — LLM Gateway & Control Plane',
  description: 'Multi-tenant OpenAI-compatible LLM gateway, prompt registry, evals, observability, and refund agent.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
