import { IProtocol } from "core/protocol/index.js";
import { IMessenger, type Message } from "core/protocol/messenger";
import { randomUUID } from "node:crypto";

class IPCMessengerBase<
  ToProtocol extends IProtocol,
  FromProtocol extends IProtocol,
> implements IMessenger<ToProtocol, FromProtocol>
{
  _sendMsg(message: Message) {
    throw new Error("Not implemented");
  }

  typeListeners = new Map<keyof ToProtocol, ((message: Message) => any)[]>();
  idListeners = new Map<string, (message: Message) => any>();

  private _handleLine(line: string) {
    try {
      const msg: Message = JSON.parse(line);
      if (msg.messageType === undefined || msg.messageId === undefined) {
        // Never log the payload: it may contain a secret (PR-1.3).
        throw new Error("Invalid message sent (missing type/id)");
      }

      const listeners = this.typeListeners.get(msg.messageType as any);
      listeners?.forEach(async (handler) => {
        try {
          const response = await handler(msg);
          if (
            response &&
            typeof response[Symbol.asyncIterator] === "function"
          ) {
            let next = await response.next();
            while (!next.done) {
              this.send(
                msg.messageType,
                {
                  done: false,
                  content: next.value,
                  status: "success",
                },
                msg.messageId,
              );
              next = await response.next();
            }
            this.send(
              msg.messageType,
              {
                done: true,
                content: next.value,
                status: "success",
              },
              msg.messageId,
            );
          } else {
            this.send(
              msg.messageType,
              {
                done: true,
                content: response,
                status: "success",
              },
              msg.messageId,
            );
          }
        } catch (e: any) {
          this.send(
            msg.messageType,
            { done: true, error: e.message, status: "error" },
            msg.messageId,
          );

          // Secret-bearing handlers: log the type only, never the error
          // (provider errors can echo credentials).
          if (
            /^(secrets\/|config\/(addModel|addCustomProviderModel|testCustomProvider|addOpenAiKey)|onboarding\/complete|addAutocompleteModel|models\/fetch)$/.test(
              String(msg.messageType),
            )
          ) {
            console.warn(`Error running handler for "${msg.messageType}"`);
          } else {
            console.warn(`Error running handler for "${msg.messageType}": `, e);
          }
          this._onErrorHandlers.forEach((handler) => {
            handler(msg, e);
          });
        }
      });

      this.idListeners.get(msg.messageId)?.(msg);
    } catch (e) {
      let truncatedLine = line;
      if (line.length > 200) {
        truncatedLine =
          line.substring(0, 100) + "..." + line.substring(line.length - 100);
      }
      // The line may contain a secret; log only its length.
      console.error(
        `Error parsing engine message line (${truncatedLine.length} chars)`,
      );
      return;
    }
  }

  private _unfinishedLine: string | undefined = undefined;

  protected _handleData(data: Buffer) {
    const d = data.toString();
    const lines = d.split(/\r\n/).filter((line) => line.trim() !== "");
    if (lines.length === 0) {
      return;
    }

    if (this._unfinishedLine) {
      lines[0] = this._unfinishedLine + lines[0];
      this._unfinishedLine = undefined;
    }
    if (!d.endsWith("\r\n")) {
      this._unfinishedLine = lines.pop();
    }
    lines.forEach((line) => this._handleLine(line));
  }

  private _onErrorHandlers: ((message: Message, error: Error) => void)[] = [];

  onError(handler: (message: Message, error: Error) => void) {
    this._onErrorHandlers.push(handler);
  }

  request<T extends keyof FromProtocol>(
    messageType: T,
    data: FromProtocol[T][0],
  ): Promise<FromProtocol[T][1]> {
    const messageId = randomUUID();
    return new Promise((resolve) => {
      const handler = (msg: Message) => {
        resolve(msg.data);
        this.idListeners.delete(messageId);
      };
      this.idListeners.set(messageId, handler);
      this.send(messageType, data, messageId);
    });
  }

  mock(data: any) {
    const d = JSON.stringify(data);
    this._handleData(Buffer.from(d));
  }

  send<T extends keyof FromProtocol>(
    messageType: T,
    data: FromProtocol[T][0],
    messageId?: string,
  ): string {
    messageId = messageId ?? randomUUID();
    const msg: Message = {
      messageType: messageType as string,
      data,
      messageId,
    };
    this._sendMsg(msg);
    return messageId;
  }

  invoke<T extends keyof ToProtocol>(
    messageType: T,
    data: ToProtocol[T][0],
  ): ToProtocol[T][1] {
    return this.typeListeners.get(messageType)?.[0]?.({
      messageId: randomUUID(),
      messageType: messageType as string,
      data,
    });
  }

  on<T extends keyof ToProtocol>(
    messageType: T,
    handler: (
      message: Message<ToProtocol[T][0]>,
    ) => Promise<ToProtocol[T][1]> | ToProtocol[T][1],
  ): void {
    if (!this.typeListeners.has(messageType)) {
      this.typeListeners.set(messageType, []);
    }
    this.typeListeners.get(messageType)?.push(handler);
  }
}

export class IpcMessenger<
    ToProtocol extends IProtocol,
    FromProtocol extends IProtocol,
  >
  extends IPCMessengerBase<ToProtocol, FromProtocol>
  implements IMessenger<ToProtocol, FromProtocol>
{
  constructor() {
    super();
    process.stdin.on("data", (data) => this._handleData(data));
    process.stdin.on("close", () => process.exit(0));
  }

  _sendMsg(msg: Message) {
    process.stdout.write(JSON.stringify(msg) + "\r\n");
  }
}
