package app

import (
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getLocalComputerRuntimeSetup(c *gin.Context) {
	runtimeKind := c.Param("runtimeType")
	if !isManagedSetupRuntime(runtimeKind) {
		a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", getLocalComputerRuntimeSetupErrorMessage())
		return
	}
	a.forwardLocalComputerRuntimeSetup(c, roomagent.LocalRuntimeSetupCommand{
		Runtime: runtimeKind,
		Action:  roomagent.LocalRuntimeSetupStatusAction,
	})
}

func (a *App) actOnLocalComputerRuntimeSetup(c *gin.Context) {
	var request httpapi.RuntimeSetupRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Runtime setup request is invalid")
		return
	}
	runtimeKind := string(request.Runtime)
	action := roomagent.LocalRuntimeSetupAction(request.Action)
	validAction := action == roomagent.LocalRuntimeSetupInstallAction ||
		action == roomagent.LocalRuntimeSetupUpdateAction ||
		action == roomagent.LocalRuntimeSetupLoginAction ||
		action == roomagent.LocalRuntimeSetupSubmitCodeAction ||
		action == roomagent.LocalRuntimeSetupCancelAction
	if !isManagedSetupRuntime(runtimeKind) || !validAction {
		a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Runtime setup request is invalid")
		return
	}
	var method string
	if request.Method != nil {
		method = strings.TrimSpace(string(*request.Method))
		if method != "" && method != "browser" && method != "device" {
			a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Runtime login method is invalid")
			return
		}
	}
	code := trimmedOptionalString(request.Code)
	if action == roomagent.LocalRuntimeSetupSubmitCodeAction {
		if code == "" || len(code) > 4096 {
			a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Authorization code is invalid")
			return
		}
	}
	a.forwardLocalComputerRuntimeSetup(c, roomagent.LocalRuntimeSetupCommand{
		Runtime: runtimeKind,
		Action:  action,
		Method:  method,
		Code:    code,
	})
}

func trimmedOptionalString(value *string) string {
	if value == nil {
		return ""
	}
	return strings.TrimSpace(*value)
}

func getLocalComputerRuntimeSetupErrorMessage() string {
	return "Runtime setup request specifies an unsupported runtime"
}

func isManagedSetupRuntime(runtimeKind string) bool {
	switch runtimeKind {
	case "codex", "claude", "pi", "antigravity":
		return true
	default:
		return false
	}
}

func (a *App) forwardLocalComputerRuntimeSetup(c *gin.Context, command roomagent.LocalRuntimeSetupCommand) {
	tenantID := c.Param("tenantId")
	ownerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	manager, ok := a.localComputers.(roomagent.RuntimeSetupManagement)
	if !ok || manager == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RUNTIME_SETUP_UNAVAILABLE", "Runtime setup is unavailable")
		return
	}
	command.TenantID, command.OwnerActorID, command.ComputerID = tenantID, ownerID, c.Param("computerId")
	status, err := manager.LocalComputerRuntimeSetup(c.Request.Context(), command)
	if err != nil {
		a.writeLocalComputerRuntimeSetupError(c, command.Action, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, runtimeSetupStatusModel(status))
}

func (a *App) writeLocalComputerRuntimeSetupError(c *gin.Context, action roomagent.LocalRuntimeSetupAction, err error) {
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline")
	case errors.Is(err, roomagent.ErrLocalComputerRuntimeSetupUnsupported):
		a.writeError(c, http.StatusConflict, "RUNTIME_SETUP_UNSUPPORTED", "Upgrade Linger on this Computer to use one-click setup")
	case errors.Is(err, roomagent.ErrLocalComputerRuntimeSetupTimeout):
		a.writeError(c, http.StatusServiceUnavailable, "RUNTIME_SETUP_TIMEOUT", "Local Computer did not answer in time")
	case errors.Is(err, roomagent.ErrLocalComputerRuntimeSetupFailed):
		var typed *roomagent.LocalRuntimeSetupError
		if errors.As(err, &typed) && typed.Code != "" {
			message := typed.Message
			if message == "" {
				message = "Local Computer could not complete runtime setup"
			}
			a.writeError(c, http.StatusBadGateway, typed.Code, message)
			return
		}
		a.writeError(c, http.StatusBadGateway, "RUNTIME_SETUP_FAILED", "Local Computer could not complete runtime setup")
	default:
		a.logger.Error("runtime setup failed", "action", string(action), "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "RUNTIME_SETUP_UNAVAILABLE", "Runtime setup is unavailable")
	}
}

func runtimeSetupStatusModel(status nodeservicesinternal.RuntimeSetupStatus) httpapi.RuntimeSetupStatus {
	model := httpapi.RuntimeSetupStatus{
		Runtime:     httpapi.ManagedSetupRuntime(status.Runtime),
		Phase:       httpapi.RuntimeSetupPhase(status.Phase),
		AuthUrl:     status.AuthUrl,
		UserCode:    status.UserCode,
		AcceptsCode: status.AcceptsCode,
	}
	if status.Progress != nil {
		model.Progress = &httpapi.RuntimeSetupProgress{
			Completed: status.Progress.Completed,
			Total:     status.Progress.Total,
		}
	}
	if status.Error != nil {
		model.Error = &httpapi.RuntimeSetupError{
			Code:      status.Error.Code,
			Message:   status.Error.Message,
			Retryable: status.Error.Retryable,
		}
	}
	return model
}
