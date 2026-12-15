import { lazy, Suspense } from "react";

const History = lazy(() =>
  import("../../components/History").then((module) => ({
    default: module.History,
  })),
);
import { ToolRail } from "../../components/ToolRail";
import { Chat } from "./Chat";

export default function GUI() {
  return (
    <div className="flex min-h-0 w-screen flex-row overflow-x-hidden">
      <aside className="no-scrollbar hidden min-h-0 w-96 overflow-y-auto border-0 border-r border-solid border-vsc-input-border 4xl:flex">
        <Suspense fallback={null}>
          <History />
        </Suspense>
      </aside>
      <main className="no-scrollbar flex min-h-0 flex-1 flex-col">
        <Chat />
      </main>
      <ToolRail />
    </div>
  );
}
