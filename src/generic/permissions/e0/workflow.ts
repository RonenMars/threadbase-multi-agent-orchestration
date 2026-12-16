import { sleep } from "@temporalio/workflow";

/** Sleeps an hour of workflow time: it only returns quickly when the server really skips time. */
export async function trivial(name: string): Promise<string> {
  await sleep("1 hour");
  return `ok ${name}`;
}
