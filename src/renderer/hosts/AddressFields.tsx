import { HOST_ADDRESS_FIELD_MAX, type HostAddress } from '@shared/hosts';
import { Field } from '../ui';

/**
 * Host, user and port fields of an SSH address, shared by the Hosts dialog's forms and the Add/Edit remote project
 * dialog so every address entry point trims and length-limits the same way (main still validates and owns the outcome).
 */

export const addressFieldClass =
  'h-[28px] w-full rounded border border-control-edge bg-bg px-[8px] text-[13px] text-fg outline-none focus-ring aria-[invalid=true]:border-removed';

/** A port as typed: empty means 22; otherwise a whole number from 1 to 65535. */
export function portOf(text: string): { port: number; error: string | null } {
  const port = text.trim() === '' ? 22 : Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? { port, error: null }
    : { port, error: 'Use a number, 1 to 65535.' };
}

export interface AddressState {
  host: string;
  user: string;
  port: string;
}

/** Host, user and port, labelled, with the port checked as typed. */
export function AddressFields({
  value,
  onChange,
  firstRef,
}: {
  value: AddressState;
  onChange: (next: AddressState) => void;
  firstRef?: React.Ref<HTMLInputElement>;
}): JSX.Element {
  const { error: portError } = portOf(value.port);
  return (
    <>
      <Field label="Host" help="A host name, or an alias from your SSH config.">
        {(control) => (
          <input
            {...control}
            ref={firstRef}
            className={addressFieldClass}
            placeholder="build-box.example.com"
            autoComplete="off"
            spellCheck={false}
            maxLength={HOST_ADDRESS_FIELD_MAX.host}
            value={value.host}
            onChange={(e) => onChange({ ...value, host: e.target.value })}
          />
        )}
      </Field>
      <Field label="User" help="The account to sign in as on that host.">
        {(control) => (
          <input
            {...control}
            className={addressFieldClass}
            placeholder="me"
            autoComplete="off"
            spellCheck={false}
            maxLength={HOST_ADDRESS_FIELD_MAX.user}
            value={value.user}
            onChange={(e) => onChange({ ...value, user: e.target.value })}
          />
        )}
      </Field>
      <Field label="Port" hint="optional" help="Leave empty to use 22." error={portError}>
        {(control) => (
          <input
            {...control}
            className={addressFieldClass}
            inputMode="numeric"
            placeholder="22"
            value={value.port}
            onChange={(e) => onChange({ ...value, port: e.target.value })}
          />
        )}
      </Field>
    </>
  );
}

export function addressReady(value: AddressState): boolean {
  return value.host.trim() !== '' && value.user.trim() !== '' && portOf(value.port).error === null;
}

export function addressFrom(value: AddressState): Pick<HostAddress, 'user' | 'host' | 'port'> {
  return { user: value.user.trim(), host: value.host.trim(), port: portOf(value.port).port };
}

