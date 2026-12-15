import { useContext, useState } from "react";
import { Input } from "../../../components";
import { Button, Card } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";

/**
 * Settings GUI for a custom OpenAI-compatible provider.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0), specifically the
 * custom provider configuration form idea in
 * `ui/desktop/src/components/settings/providers/` (CustomProviderForm).
 * Clean-room reimplementation in Continue's component style; no goose
 * code or branding.
 *
 * The token field is masked and cleared after a successful add.
 * Desktop main strips it into the SecretStore (system keychain, no
 * plaintext fallback; session-only with a warning when no keychain is
 * available) and config.yaml only gets a `${{ secrets.NAME }}` reference.
 */

type Status =
  | { kind: "idle" }
  | { kind: "testing" }
  | { kind: "adding" }
  | { kind: "success"; message: string }
  | { kind: "error"; message: string };

const ERROR_LABELS: Record<string, string> = {
  auth: "Authentication failed",
  not_found: "Endpoint not found",
  timeout: "Timed out",
  network: "Network error",
  http: "Provider error",
  invalid_url: "Invalid URL",
  invalid_response: "Unexpected response",
};

export function CustomProviderSection() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [name, setName] = useState("");
  const [apiBase, setApiBase] = useState("http://localhost:11434/v1");
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [contextLength, setContextLength] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  const busy = status.kind === "testing" || status.kind === "adding";
  const canTest = apiBase.trim().length > 0 && !busy;
  const canAdd = canTest && model.trim().length > 0;

  async function handleTestConnection() {
    setStatus({ kind: "testing" });
    const response = await ideMessenger.request("config/testCustomProvider", {
      apiBase: apiBase.trim(),
      apiKey: apiKey || undefined,
    });
    if (response.status === "error" || !response.content) {
      setStatus({
        kind: "error",
        message: "Test connection failed unexpectedly. See core logs.",
      });
      return;
    }
    const result = response.content;
    if (!result.ok) {
      const label = ERROR_LABELS[result.error?.kind ?? ""] ?? "Error";
      setStatus({
        kind: "error",
        message: `${label}: ${result.error?.message ?? "Unknown error"}`,
      });
      return;
    }
    setModels(result.models);
    if (result.models.length > 0 && !result.models.includes(model)) {
      setModel(result.models[0]);
    }
    setStatus({
      kind: "success",
      message:
        result.models.length > 0
          ? `Connected. Found ${result.models.length} model(s) — pick one below.`
          : "Connected, but the provider returned no models. Enter a model id manually.",
    });
  }

  async function handleAddModel() {
    setStatus({ kind: "adding" });
    const parsedContextLength = Number.parseInt(contextLength, 10);
    const response = await ideMessenger.request(
      "config/addCustomProviderModel",
      {
        name: name.trim() || model.trim(),
        apiBase: apiBase.trim(),
        apiKey: apiKey || undefined,
        model: model.trim(),
        contextLength:
          Number.isFinite(parsedContextLength) && parsedContextLength > 0
            ? parsedContextLength
            : undefined,
      },
    );
    if (response.status === "error" || !response.content) {
      setStatus({
        kind: "error",
        message: "Adding the model failed unexpectedly. See core logs.",
      });
      return;
    }
    const result = response.content;
    if (!result.added) {
      setStatus({
        kind: "error",
        message: result.error ?? "Model was not added.",
      });
      return;
    }
    // Never keep the plaintext token around after it has been stored.
    setApiKey("");
    setShowApiKey(false);
    setStatus({
      kind: "success",
      message:
        `Added "${result.name}" to config.yaml.` +
        (result.secretRef
          ? ` Token stored in the system keychain (session-only if no keychain is available); config references ${result.secretRef}.`
          : " No token was stored."),
    });
  }

  return (
    <Card>
      <div className="flex flex-col gap-3">
        <div>
          <h3 className="m-0 text-sm font-semibold">
            Custom OpenAI-compatible provider
          </h3>
          <p className="text-description-muted m-0 mt-1 text-xs">
            Point Continue at any OpenAI-compatible endpoint (local server,
            gateway, hosted API). The token is stored in your system keychain —
            config.yaml only gets a secret reference, never the plaintext token.
            Without a keychain it is kept for this session only.
          </p>
        </div>

        <label className="block text-xs font-medium">
          Display name
          <Input
            className="mt-1 w-full"
            placeholder="My provider"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        <label className="block text-xs font-medium">
          API base URL
          <Input
            className="mt-1 w-full"
            placeholder="http://localhost:11434/v1"
            value={apiBase}
            onChange={(e) => setApiBase(e.target.value)}
          />
        </label>

        <label className="block text-xs font-medium">
          API token (optional for local servers)
          <div className="mt-1 flex items-center gap-2">
            <Input
              className="w-full"
              type={showApiKey ? "text" : "password"}
              autoComplete="off"
              placeholder="••••••••"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => setShowApiKey(!showApiKey)}
            >
              {showApiKey ? "Hide" : "Show"}
            </Button>
          </div>
          {apiKey && (
            <span className="text-description-muted mt-1 block text-xs">
              Will be stored in the system keychain, referenced from config.yaml
              as a secret.
            </span>
          )}
        </label>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            disabled={!canTest}
            onClick={() => void handleTestConnection()}
          >
            {status.kind === "testing" ? "Testing…" : "Test connection"}
          </Button>
          <span className="text-description-muted text-xs">
            Fetches the model list from /v1/models
          </span>
        </div>

        {models.length > 0 ? (
          <label className="block text-xs font-medium">
            Model
            <select
              className="bg-input text-foreground mt-1 w-full rounded px-2 py-1.5 text-sm"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            >
              {models.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="block text-xs font-medium">
            Model id
            <Input
              className="mt-1 w-full"
              placeholder="Run Test connection, or type a model id"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
        )}

        <label className="block text-xs font-medium">
          Context length (optional)
          <Input
            className="mt-1 w-full"
            type="number"
            min={1}
            placeholder="e.g. 32768"
            value={contextLength}
            onChange={(e) => setContextLength(e.target.value)}
          />
        </label>

        {status.kind === "error" && (
          <p className="text-error m-0 text-xs" role="alert">
            {status.message}
          </p>
        )}
        {status.kind === "success" && (
          <p className="m-0 text-xs" role="status">
            {status.message}
          </p>
        )}

        <Button
          type="button"
          disabled={!canAdd}
          onClick={() => void handleAddModel()}
        >
          {status.kind === "adding" ? "Adding…" : "Add model to config"}
        </Button>
      </div>
    </Card>
  );
}
