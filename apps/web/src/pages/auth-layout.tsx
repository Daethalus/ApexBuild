import { SparklesIcon } from "lucide-react";
import { Outlet } from "react-router";

export default function AuthLayout() {
  return (
    <main className="flex min-h-dvh w-full flex-col items-center justify-center gap-8 bg-background px-4 py-12">
      <div className="flex items-center gap-2 font-semibold text-lg tracking-tight">
        <span className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
          <SparklesIcon className="size-4" />
        </span>
        ApexBuild
      </div>
      <Outlet />
    </main>
  );
}
