/**
 * Stripe 列表接口的游标翻页(starting_after)。
 * 手写而不是用 SDK 的 autoPaging:只依赖 { data, has_more } 形状,单测里用普通对象即可 mock。
 */
export async function listAll<T extends { id: string }>(
  fetchPage: (startingAfter: string | undefined) => Promise<{ data: T[]; has_more?: boolean }>,
  max = 1000,
): Promise<T[]> {
  const out: T[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await fetchPage(startingAfter);
    out.push(...page.data);
    const last = page.data[page.data.length - 1];
    if (!page.has_more || !last || out.length >= max) break;
    startingAfter = last.id;
  }
  return out;
}
