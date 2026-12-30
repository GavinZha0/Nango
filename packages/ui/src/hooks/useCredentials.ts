// Shared hook to load, optionally filter, and alphabetically sort credentials.
import { useCallback, useEffect, useMemo, useState } from "react";
import { alphabeticCompare, type PublicCredentialRecord } from "@nango/shared";
import { api } from "../lib/api";

export function useCredentials(filter?: (cred: PublicCredentialRecord) => boolean) {
  const [raw, setRaw] = useState<PublicCredentialRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const { items } = await api.listCredentials();
      setRaw(items);
    } catch {
      // Ignore fetch errors; caller UI shows empty list.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    api
      .listCredentials()
      .then(({ items }) => {
        if (active) setRaw(items);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const credentials = useMemo(() => {
    const list = filter ? raw.filter(filter) : raw;
    return [...list].sort((a, b) => alphabeticCompare(a.name, b.name));
  }, [raw, filter]);

  return { credentials, loading, reload };
}
