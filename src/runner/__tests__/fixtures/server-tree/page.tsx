import { Badge, Counter } from "./Counter";

// Fixture server page: async, reads its params, renders client components
// with server-rendered children.
async function Heading({ text }: { text: string }) {
  await Promise.resolve();
  return <h1>{text}</h1>;
}

export default async function Page({ params, searchParams }: { params: Record<string, string>; searchParams: Record<string, string | string[]> }) {
  return (
    <>
      <Heading text={`shop ${params.name}`} />
      <Counter start={Number(searchParams.start ?? 0)}>
        <Badge text="new" />
        <span>from the server</span>
      </Counter>
    </>
  );
}
