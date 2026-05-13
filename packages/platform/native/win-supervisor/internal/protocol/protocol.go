// Package protocol defines the supervisor's control-pipe wire format.
// All frames are UTF-8 NDJSON; one JSON object per line.
//
// See docs/13-platform-spec.md §4.1.1.
package protocol

const ProtocolVersion = 1

// SpawnSpec is the JSON file the Node parent writes and passes via
// `--spec-file`. The supervisor parses it once at startup and deletes the
// file (delete failure is a warning, not a fatal error).
type SpawnSpec struct {
	ProtocolVersion   int               `json:"protocolVersion"`
	JobName           string            `json:"jobName"`
	Command           string            `json:"command"`
	Args              []string          `json:"args"`
	Cwd               string            `json:"cwd"`
	Env               map[string]string `json:"env"`
	Stdin             string            `json:"stdin"`
	Stdout            string            `json:"stdout"`
	Stderr            string            `json:"stderr"`
	GracefulStopMs    int               `json:"gracefulStopMs"`
	ParentHeartbeatMs int               `json:"parentHeartbeatMs"`
}

// ReadyFrame is emitted exactly once after the child has been spawned and
// successfully assigned to the Job Object.
type ReadyFrame struct {
	Type          string `json:"type"` // always "ready"
	SupervisorPid int    `json:"supervisorPid"`
	ChildPid      int    `json:"childPid"`
	JobName       string `json:"jobName"`
}

// ChildExitFrame is emitted when the child process exits. Windows has no
// POSIX-style signals so Signal is always nil on this platform; the field is
// preserved for parity with the wire format documented in the spec.
type ChildExitFrame struct {
	Type       string  `json:"type"` // always "child_exit"
	Code       *int    `json:"code"`
	Signal     *string `json:"signal"`
	DurationMs int64   `json:"durationMs"`
}

// ErrorFrame is emitted for protocol/runtime errors observed by the supervisor.
type ErrorFrame struct {
	Type      string `json:"type"` // always "error"
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

// Error codes emitted by the supervisor. Parent-side recovery dispatches on
// these strings — do not change without an architecture update.
const (
	ErrSpecParseFailed     = "SPEC_PARSE_FAILED"
	ErrControlPipeFailed   = "CONTROL_PIPE_FAILED"
	ErrJobObjectFailed     = "JOB_OBJECT_FAILED"
	ErrChildSpawnFailed    = "CHILD_SPAWN_FAILED"
	ErrAssignJobFailed     = "ASSIGN_JOB_FAILED"
	ErrUnsupportedCommand  = "UNSUPPORTED_COMMAND"
	ErrProtocolVersion     = "PROTOCOL_VERSION_MISMATCH"
)

// Command is the union type accepted on the control pipe from the parent.
type Command struct {
	Type       string `json:"type"`
	Mode       string `json:"mode,omitempty"`
	DeadlineMs int    `json:"deadlineMs,omitempty"`
}

const (
	CmdStop       = "stop"
	CmdCloseStdin = "close_stdin"
)

const (
	StopModeGraceful = "graceful"
	StopModeForce    = "force"
)
