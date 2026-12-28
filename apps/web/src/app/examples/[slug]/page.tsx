import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { DemoPage, demoMetadata } from '@/components/demo/demo-page';
import { loadRecordings } from '@/lib/demo-files';

// Only the pages built from the recordings exist.
export const dynamicParams = false;

// The first recording is the home page.
export function generateStaticParams() {
  return loadRecordings().slice(1).map(({ slug }) => ({ slug }));
}

type Props = { params: Promise<{ slug: string }> };

async function find({ params }: Props) {
  const { slug } = await params;
  const recordings = loadRecordings();
  const at = recordings.findIndex((r, i) => i > 0 && r.slug === slug);
  if (at < 0) notFound();
  const next = recordings[at + 1];
  return { recording: recordings[at], next: next ? `/examples/${next.slug}` : '/' };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { recording } = await find(props);
  return demoMetadata(`${recording.question} · Cortex`, `/examples/${recording.slug}`);
}

export default async function ExamplePage(props: Props) {
  return <DemoPage {...await find(props)} />;
}
