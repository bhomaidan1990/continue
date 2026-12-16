import type { FromWebviewProtocol } from ".";
import type {
  GeneratorReturnType,
  GeneratorYieldType,
  WebviewGeneratorMessage,
  WebviewSingleMessage,
} from "@continuedev/shared/protocol/util";

export type * from "@continuedev/shared/protocol/util";

export type WebviewSingleProtocolMessage<T extends keyof FromWebviewProtocol> =
  WebviewSingleMessage<FromWebviewProtocol[T][1]>;

export type WebviewProtocolGeneratorMessage<
  T extends keyof FromWebviewProtocol,
> = WebviewGeneratorMessage<
  GeneratorYieldType<FromWebviewProtocol[T][1]>,
  GeneratorReturnType<FromWebviewProtocol[T][1]>
>;
