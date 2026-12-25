import { Suspense } from "react";
import { CompanyReturnViewPage } from "@/features/pharmacy/ui/pharmacy-pages";

export default function Page() {
  return (
    <Suspense fallback={null}>
      <CompanyReturnViewPage />
    </Suspense>
  );
}
