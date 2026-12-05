package deviceauth

import (
	"github.com/0cv/herdr-mobile-relay/internal/transport"
	"testing"
)

func TestDesktopInvitationConsumedAndLastDeviceRevocable(t *testing.T) {
	store, err := Open(t.TempDir(), WithDesktopManagement())
	if err != nil {
		t.Fatal(err)
	}
	i, err := store.CreateInvitation("Test", RoleController, "en")
	if err != nil {
		t.Fatal(err)
	}
	selector := transport.E2EEAuthSelector{Kind: "invitation", ID: i.InvitationID, Version: 1, Locale: "en"}
	result, err := store.CompleteE2EEAuth(t.Context(), selector, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CompleteE2EEAuth(t.Context(), selector, true); err == nil {
		t.Fatal("one-use ticket accepted twice")
	}
	if _, err := store.RevokeCredential(result.Identity.CredentialID); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.AuthorizeCredential(result.Identity.CredentialID, 1); ok {
		t.Fatal("revoked device remained authorized")
	}
}
