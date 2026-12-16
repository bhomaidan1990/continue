// Design adapted from aaif-goose/goose (Apache-2.0), memory extension GUI.
// Reimplemented for Continue; no goose branding.
import { PencilIcon, TrashIcon } from "@heroicons/react/24/outline";
import type { MemoryFact } from "@continuedev/shared/contracts/memory";
import { useCallback, useContext, useEffect, useState } from "react";
import { Button, Card, EmptyState } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { ConfigHeader } from "../components/ConfigHeader";

export function MemorySection() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [facts, setFacts] = useState<MemoryFact[]>([]);
  const [draft, setDraft] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    const result = await ideMessenger.request("memory/list", undefined);
    if (result.status === "success") {
      setFacts(result.content);
    } else {
      setError(result.error);
    }
    setLoading(false);
  }, [ideMessenger]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const addFact = async () => {
    if (!draft.trim()) {
      return;
    }
    setError(null);
    const result = await ideMessenger.request("memory/add", {
      text: draft.trim(),
      source: "gui",
    });
    if (result.status === "error") {
      // e.g. secret-looking facts are refused by core.
      setError(result.error);
      return;
    }
    setDraft("");
    await refresh();
  };

  const saveEdit = async (id: string) => {
    setError(null);
    const result = await ideMessenger.request("memory/update", {
      id,
      text: editValue.trim(),
    });
    if (result.status === "error") {
      setError(result.error);
      return;
    }
    setEditingId(null);
    await refresh();
  };

  const deleteFact = async (id: string) => {
    await ideMessenger.request("memory/delete", { id });
    await refresh();
  };

  return (
    <div className="flex flex-col">
      <ConfigHeader
        title="Memory"
        subtext="Facts remembered across sessions, stored locally in ~/.continue/memory.json. Never store secrets, API keys, or passwords here — secret-looking facts are refused."
        showAddButton={false}
      />
      <div className="mb-4 flex gap-2">
        <input
          className="flex-1 rounded-md border border-none bg-vsc-input-background px-2 py-1 text-sm text-vsc-foreground outline-none focus:outline-none"
          placeholder="Remember a fact, e.g. I prefer explanations in German"
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyUp={(e) => {
            if (e.key === "Enter") {
              void addFact();
            }
          }}
        />
        <Button variant="primary" size="sm" onClick={() => void addFact()}>
          Add
        </Button>
      </div>
      {error && <p className="mb-3 text-sm text-error">{error}</p>}
      {loading ? (
        <p className="text-sm text-description">Loading memory…</p>
      ) : facts.length === 0 ? (
        <EmptyState message="No facts remembered yet. Add one above, or ask the agent to remember something." />
      ) : (
        <Card className="!p-0">
          <div className="flex flex-col">
            {facts.map((fact) => (
              <div
                key={fact.id}
                className="flex items-center gap-2 border-0 border-b border-solid border-border px-3 py-2 last:border-b-0"
              >
                {editingId === fact.id ? (
                  <>
                    <input
                      className="flex-1 rounded-md border border-none bg-vsc-input-background px-2 py-1 text-sm text-vsc-foreground outline-none focus:outline-none"
                      type="text"
                      value={editValue}
                      autoFocus
                      onChange={(e) => setEditValue(e.target.value)}
                      onKeyUp={(e) => {
                        if (e.key === "Enter") {
                          void saveEdit(fact.id);
                        } else if (e.key === "Escape") {
                          setEditingId(null);
                        }
                      }}
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void saveEdit(fact.id)}
                    >
                      Save
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setEditingId(null)}
                    >
                      Cancel
                    </Button>
                  </>
                ) : (
                  <>
                    <span className="flex-1 text-sm">{fact.text}</span>
                    <span className="text-xs text-description-muted">
                      {new Date(fact.updatedAt).toLocaleDateString()}
                    </span>
                    <button
                      aria-label="Edit fact"
                      className="cursor-pointer border-none bg-transparent p-1"
                      onClick={() => {
                        setEditingId(fact.id);
                        setEditValue(fact.text);
                      }}
                    >
                      <PencilIcon className="h-4 w-4" />
                    </button>
                    <button
                      aria-label="Delete fact"
                      className="cursor-pointer border-none bg-transparent p-1"
                      onClick={() => void deleteFact(fact.id)}
                    >
                      <TrashIcon className="h-4 w-4" />
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
