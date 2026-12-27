import {
  api as baseApi,
  ApiError,
  call as baseCall,
} from "../../../../packages/api-client";
import { localizeApiMessage } from "./api-messages";

export { csrf, ApiError } from "../../../../packages/api-client";
export type * from "../../../../packages/api-client/contracts";

/** No connection, or the service is busy or down: nothing is known about the sign-in itself. */
export const serviceUnavailable = (reason: unknown) =>
  !(reason instanceof ApiError) || reason.status === 429 || reason.status >= 500;

/** Exports, deletion and security settings are open for five minutes after a confirmed sign-in. */
export const needsConfirmation = (reason: unknown) =>
  reason instanceof ApiError && reason.code === "identity_reauthentication_required";

/** API errors read in the page's language; codes and statuses are unchanged. */
function localized(error: unknown): never {
  if (error instanceof ApiError && typeof document !== "undefined") {
    const message = localizeApiMessage(error.message, document.documentElement.lang);
    if (message !== error.message) throw new ApiError(message, error.status, error.code);
  }
  throw error;
}

export const call: typeof baseCall = (...args) => baseCall(...args).catch(localized);
export const api = ((operation, options) =>
  baseApi(operation, options).catch(localized)) as typeof baseApi;
