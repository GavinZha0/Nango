import type { Ref } from "react";
import type { PublicCredentialRecord } from "@nango/shared";

interface CredentialSelectProps {
  ref?: Ref<HTMLSelectElement>;
  credentials: readonly PublicCredentialRecord[];
  value: string;
  onChange: (value: string) => void;
  className: string;
  emptyLabel: string;
  placeholder?: string;
  formatOption?: (cred: PublicCredentialRecord) => string;
}

export function CredentialSelect({
  ref,
  credentials,
  value,
  onChange,
  className,
  emptyLabel,
  placeholder = "Select credential…",
  formatOption,
}: CredentialSelectProps) {
  const hasCurrent = !value || credentials.some((c) => c.name === value);

  return (
    <select
      ref={ref}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={className}
    >
      <option value="" disabled>
        {credentials.length === 0 ? emptyLabel : placeholder}
      </option>
      {!hasCurrent && <option value={value}>{value} (missing — select a valid credential)</option>}
      {credentials.map((c) => (
        <option key={c.id} value={c.name}>
          {formatOption
            ? formatOption(c)
            : `${c.name} (${c.authType}${c.provider ? ` · ${c.provider}` : ""})`}
        </option>
      ))}
    </select>
  );
}
