import { guardedFetch } from "lib/ssrf";

export interface HttpActivityInput {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  timeout?: number;
}

export interface HttpActivityOutput {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: unknown;
}

export async function executeHttpActivity(
  input: HttpActivityInput,
): Promise<HttpActivityOutput> {
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    input.timeout ?? 30000,
  );

  // Validate URL format before attempting fetch
  if (!input.url || typeof input.url !== "string" || !input.url.trim()) {
    throw new Error("URL is required (received empty or missing value)");
  }

  try {
    new URL(input.url);
  } catch {
    throw new Error(
      `Invalid URL: "${input.url}". Ensure the URL includes a scheme (https://) and is a valid address`,
    );
  }

  try {
    // The outbound guard vets the resolved address, pins the connection to
    // it, and re-vets every redirect hop (max 5)
    const response = await guardedFetch(input.url, {
      method: input.method,
      headers: input.headers,
      body: input.body,
      signal: controller.signal,
    });

    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });

    let body: unknown;
    const contentType = response.headers.get("content-type");
    if (contentType?.includes("application/json")) {
      body = await response.json();
    } else {
      body = await response.text();
    }

    return {
      status: response.status,
      statusText: response.statusText,
      headers,
      body,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
