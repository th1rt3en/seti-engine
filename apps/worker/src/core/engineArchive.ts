// The archive is written through the engine service (PUT /archive), which runs on Cloud Run and writes to Google Cloud Storage with the
// credentials of its own service account (decision D25). The Worker therefore holds no Google key.
import type { Archive } from "./archive.js";
import type { Signer } from "./engineAuth.js";
import { engineRequest, reasonOf } from "./engineRequest.js";

export class EngineArchive implements Archive {
  private readonly fetcher: typeof fetch;

  constructor(
    private readonly baseUrl: string,
    fetcher?: typeof fetch,
    private readonly sign?: Signer,
  ) {
    this.fetcher = fetcher ?? ((input, init) => fetch(input, init));
  }

  async put(path: string, body: unknown): Promise<void> {
    const payload = JSON.stringify({ path, body });
    const { fetcher, baseUrl, sign } = this;
    const { status, json } = await engineRequest({ fetcher, baseUrl, sign, method: "PUT", path: "/archive", payload });
    if (status < 200 || status > 299) throw new Error(`archive write of ${path} answered ${status}${reasonOf(json)}`);
  }
}
