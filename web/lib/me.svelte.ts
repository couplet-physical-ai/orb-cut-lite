/** The signed-in person (`GET /api/me`), loaded once per page and shared by the header and pages. */
import type { Me } from "../../shared/protocol";
import { api } from "./api";

class MeStore {
  me = $state.raw<Me | null>(null);
  error = $state<string | null>(null);
  private loading: Promise<Me | null> | null = null;

  load(): Promise<Me | null> {
    if (this.me) return Promise.resolve(this.me);
    this.loading ??= api("GET /api/me")
      .then((m) => {
        this.me = m;
        this.error = null;
        return m;
      })
      .catch((err: Error) => {
        this.error = err.message;
        this.loading = null;
        return null;
      });
    return this.loading;
  }
}

export const meStore = new MeStore();
