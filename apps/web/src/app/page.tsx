import type { Metadata } from 'next';
import { DemoPage, demoMetadata } from '@/components/demo/demo-page';
import { SignIn } from '@/components/sign-in';
import { loadRecordings } from '@/lib/demo-files';

export function generateMetadata(): Metadata {
  return loadRecordings().length ? demoMetadata('Cortex: see which code an answer came from', '/') : {};
}

// With a recording, this page is static: it must never read a session, the API or the database.
export default function Home() {
  const [first, second] = loadRecordings();
  if (!first) return <SignIn />;
  return <DemoPage recording={first} next={second && `/examples/${second.slug}`} />;
}
