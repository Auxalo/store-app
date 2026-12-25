/**
 * Parts that most of the app's first screens use (the counter, products, sales, purchases, returns).
 * Every page fetches the screens in its menu ahead of time, and the build gives each screen its own
 * copy of what the shell around them does not have: a first visit downloaded these two to four
 * times (some 20 KB). Loaded with the shell, there is one copy. See tests/e2e/budget.spec.ts.
 */
import "@/components/shared/list-toolbar";
import "@/components/ui/select";
import "@/hooks/use-batches";
