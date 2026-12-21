import { useState, type FormEvent } from "react";
import { api, type ProfileRecord } from "../api";
import { Button, Field, Input, Modal } from "../primitives";
import { useToast } from "./Toast";

interface CreateCompanyModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (profile: ProfileRecord) => void;
}

function suggestSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

export function CreateCompanyModal({ open, onClose, onCreated }: CreateCompanyModalProps) {
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [idEdited, setIdEdited] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const resetAndClose = () => {
    setName("");
    setId("");
    setIdEdited(false);
    setError(null);
    onClose();
  };

  const handleNameChange = (value: string) => {
    setName(value);
    if (!idEdited) setId(suggestSlug(value));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Company name is required.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await api.createCompanyProfile({
        name: trimmedName,
        id: id.trim() || undefined,
      });
      toast(`Created company profile "${created.profile.name}".`, "success");
      setName("");
      setId("");
      setIdEdited(false);
      onCreated(created.profile);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create company profile.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={resetAndClose}
      size="md"
      layout="padded"
      closeOnEscape={false}
      closeButtonVariant="ghost-plain"
      closeButtonSize="sm"
      closeIcon="✕"
      title="New company profile"
      description="All company fields start empty. You can fill in services, tech, team size, projects, and facts on the next screen."
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <Field label="Company name" htmlFor="company-profile-name">
          <Input
            id="company-profile-name"
            type="text"
            required
            autoFocus
            variant="subtle"
            size="lg"
            value={name}
            onChange={(e) => handleNameChange(e.target.value)}
          />
        </Field>

        <Field
          label="Profile id"
          htmlFor="company-profile-id"
          hint={
            <>
              Lowercase letters, digits, hyphens, or underscores. Used for its folder under <code>profile/companies/</code>.
            </>
          }
        >
          <Input
            id="company-profile-id"
            type="text"
            variant="subtle"
            size="lg"
            mono
            value={id}
            onChange={(e) => {
              setIdEdited(true);
              setId(e.target.value.toLowerCase());
            }}
            pattern="[a-z0-9][a-z0-9_-]{0,47}"
          />
        </Field>

        {error && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-700">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost-slate" size="compact" onClick={resetAndClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary-solid"
            size="compact-strong"
            disabled={submitting}
          >
            {submitting ? "Creating..." : "Create company profile"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
