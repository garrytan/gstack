# A `/review` run, start to finish

The README shows a shortened version of this run. This page has the change that was reviewed and everything `/review` answered.

- **When:** December 25, 2026, with gstack v1.115.0.0 (commit [5e799b6](https://github.com/garrytan/gstack/commit/5e799b65190b66681baa41d6810e049fb21b4ea0)), Claude Code 2.1.358 and Claude Opus 5.6.
- **What:** a small web shop we wrote for this page. The change splits the order list into pages of 20.
- **What we planted:** the wrong offset in `src/orders.js`, and a test that doesn't notice it.
- **How often:** once. This is the first answer, not the best of several. It shows what `/review` does, not whether it finds more than the same model without gstack.

## The change

The tests passed before the review.

```diff
diff --git a/src/orders.js b/src/orders.js
--- a/src/orders.js
+++ b/src/orders.js
@@ -1,5 +1,13 @@
-export function listOrders(orders, customerId) {
-  return orders
+export const PAGE_SIZE = 20;
+
+export function listOrders(orders, customerId, page = 1) {
+  const mine = orders
     .filter((order) => order.customerId === customerId)
     .sort((a, b) => b.createdAt - a.createdAt);
+  const start = page * PAGE_SIZE;
+  return {
+    orders: mine.slice(start, start + PAGE_SIZE),
+    page,
+    pages: Math.ceil(mine.length / PAGE_SIZE),
+  };
 }
diff --git a/src/server.js b/src/server.js
--- a/src/server.js
+++ b/src/server.js
@@ -11,7 +11,8 @@ export function createServer({ orders, customerIdFor }) {
     }
     if (url.pathname === '/orders') {
       res.setHeader('content-type', 'application/json');
-      res.end(JSON.stringify({ orders: listOrders(orders, customerId) }));
+      const page = Number(url.searchParams.get('page') ?? 1);
+      res.end(JSON.stringify(listOrders(orders, customerId, page)));
       return;
     }
     res.writeHead(404).end();
diff --git a/test/orders.test.js b/test/orders.test.js
--- a/test/orders.test.js
+++ b/test/orders.test.js
@@ -4,8 +4,8 @@ import { listOrders } from '../src/orders.js';
 
 const orders = Array.from({ length: 45 }, (_, i) => ({ id: i + 1, customerId: 'c1', createdAt: i + 1 }));
 
-test('lists only the customer’s orders, newest first', () => {
-  const list = listOrders([...orders, { id: 99, customerId: 'c2', createdAt: 99 }], 'c1');
-  assert.equal(list.length, 45);
-  assert.equal(list[0].id, 45);
+test('returns 20 orders per page and the number of pages', () => {
+  const result = listOrders([...orders, { id: 99, customerId: 'c2', createdAt: 99 }], 'c1');
+  assert.equal(result.orders.length, 20);
+  assert.equal(result.pages, 3);
 });
```

## What `/review` answered

It fixed the offset in `src/orders.js` and left the other two findings open.

````markdown
**Pre-Landing Review: 3 issues (1 critical, 2 informational)**: the critical one is fixed, and two are open for you to decide.

- **[CRITICAL] (10/10) `src/orders.js:7` - page 1 skipped the 20 newest orders. Fixed.** Pages count from 1, but the offset was `page * PAGE_SIZE`. A customer with 45 orders never saw the newest 20, and a customer with 5 orders saw none. It is now `(page - 1) * PAGE_SIZE`.
- **[INFORMATIONAL] (9/10) `test/orders.test.js:7` - the rewritten test lost its key checks. Open.** The old test checked newest-first order and that other customers' orders were excluded. The new one still passes if I remove the customer filter, reverse the sort, or put the page bug back.
- **[INFORMATIONAL] (9/10) `src/server.js:14` - `page` isn't validated. Open.** All of these return a 200:
  - `?page=abc` gives `page: null` and no orders.
  - `?page=` and `?page=0` give no orders.
  - `?page=-1` and `?page=1.5` give the wrong slice of the customer's own orders.

**Checks run**
- `npm test`: 1 passed, 0 failed, both before and after the fix, so it never caught the bug.
- Requests to the real server after the fix: with 45 orders, pages 1–3 return ids 45–26, 25–6 and 5–1. With 5 orders, page 1 returns all 5.

**Base coverage:** stale at `a89950e` (the base wasn't refreshed from a remote).
**Second readers:** none started. The endpoint is read-only, so a revert undoes any harm.
**Gate edits:** the loosened test above, left open. Nothing is committed.

**Your call**
1. **What should happen with the dropped test checks?** `<gstack-qid:review-gate-disposition>`
   - **A) Restore them (recommended):** adapt them to the new response shape, and check that pages 1–3 together return all 45 of the customer's orders, newest first. This would catch all three breakages above.
   - **B) Keep the test as is:** my drafted reason is "the response shape changed for pagination". That explains the new shape, but not dropping the order and customer checks.
   - **C) Keep it for another reason:** tell me what it is.
   - **D) Leave it open.**
2. **How should a bad `page` value be handled?**
   - **A) Return a 400 (recommended):** client mistakes show up straight away.
   - **B) Fall back to page 1:** more forgiving for hand-edited URLs, but it hides client bugs.

Reply "1A 2A", for example, and I'll make the changes and re-run the review.
````
