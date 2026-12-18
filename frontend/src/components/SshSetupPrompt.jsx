import React, { useEffect } from 'react';
import { Lock, AlertTriangle } from 'lucide-react';

// Copy for the two states in which this launcher can't use SSH yet. `status`
// is the backend's SSH status: "disabled" (the device authorizes no keys) or
// "mismatch" (it authorizes other keys, but not this launcher's).
export const SSH_SETUP_COPY = {
  disabled: {
    title: "SSH isn't enabled on this device",
    body: "Install this launcher's SSH key to enable SSH access to the EVE-OS shell.",
    action: 'Enable SSH',
  },
  mismatch: {
    title: "This launcher's key isn't on the device",
    body: "SSH is enabled for other keys. Add this launcher's key to use the terminal. Existing keys are kept.",
    action: 'Add key',
  },
};

// Small popover that turns the "SSH must be enabled first" dead end into the
// fix. Anchored by its (position: relative) parent; the parent also carries
// data-ssh-setup so App's outside-click handler leaves clicks inside alone.
// Setting up SSH is a cloud-config change, so `onConfirm` is the same
// handler as the SSH chip's click.
const SshSetupPrompt = ({ status, busy = false, onConfirm, onClose }) => {
  const copy = SSH_SETUP_COPY[status] || SSH_SETUP_COPY.disabled;
  const Icon = status === 'mismatch' ? AlertTriangle : Lock;

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="ssh-setup-prompt" role="dialog" aria-label={copy.title}>
      <div className="ssh-setup-prompt-title">
        <Icon size={14} />
        <span>{copy.title}</span>
      </div>
      <div className="ssh-setup-prompt-body">{copy.body}</div>
      <div className="ssh-setup-prompt-actions">
        <button type="button" className="ssh-setup-prompt-cancel" onClick={onClose}>Cancel</button>
        <button type="button" className="ssh-setup-prompt-confirm" onClick={onConfirm} disabled={busy}>
          {copy.action}
        </button>
      </div>
    </div>
  );
};

export default SshSetupPrompt;
