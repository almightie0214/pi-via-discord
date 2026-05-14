//go:build windows

// pi-discord-win-supervisor is the Win32 Job Object supervisor described in
// docs/13-platform-spec.md §4.1.1. It is intentionally minimal: it knows how
// to read a spawn spec, open a control pipe, create a Job Object, spawn one
// child, assign it to the job, proxy its stdio byte-for-byte, and tear
// everything down deterministically on stop/disconnect.
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/anthropics/pi-discord/packages/platform/native/win-supervisor/internal/protocol"
	"github.com/anthropics/pi-discord/packages/platform/native/win-supervisor/internal/winjob"
)

func main() {
	os.Exit(run())
}

func run() int {
	var specFile, pipePath string
	flag.StringVar(&specFile, "spec-file", "", "absolute path to spawn spec JSON")
	flag.StringVar(&pipePath, "control-pipe", "", `Windows named pipe path (e.g. \\.\pipe\foo)`)
	flag.Parse()

	if specFile == "" || pipePath == "" {
		fmt.Fprintln(os.Stderr, "usage: pi-discord-win-supervisor --spec-file <path> --control-pipe <name>")
		return 2
	}

	spec, err := readSpec(specFile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "spec parse failed: %v\n", err)
		return 3
	}
	_ = os.Remove(specFile) // best-effort cleanup; warning only per spec

	if spec.ProtocolVersion != protocol.ProtocolVersion {
		fmt.Fprintf(os.Stderr, "protocol version mismatch: got %d want %d\n", spec.ProtocolVersion, protocol.ProtocolVersion)
		return 4
	}

	pipe, err := os.OpenFile(pipePath, os.O_RDWR, 0)
	if err != nil {
		fmt.Fprintf(os.Stderr, "control pipe connect failed: %v\n", err)
		return 5
	}
	defer pipe.Close()
	w := newPipeWriter(pipe)

	jobHandle, err := winjob.CreateJob(spec.JobName)
	if err != nil {
		emitErr(w, protocol.ErrJobObjectFailed, err.Error())
		return 6
	}
	var jobClosed sync.Once
	closeJob := func() {
		jobClosed.Do(func() {
			_ = winjob.Close(jobHandle)
		})
	}
	defer closeJob()

	cmd := exec.Command(spec.Command, spec.Args...)
	cmd.Dir = spec.Cwd
	cmd.Env = envSlice(spec.Env)
	// Don't pop a console window for the pi child on Windows. The bot
	// is typically run hidden (PM2 / NSSM / service), but pi is a
	// console subsystem app, so Windows would otherwise attach a
	// fresh console + window each spawn — visible as a transient cmd
	// flash on every workspace activation. CREATE_NO_WINDOW (0x08000000)
	// suppresses it without affecting stdio piping.
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
	// After child exit, Go's cmd.Wait otherwise waits forever for the
	// stdin-copy goroutine to finish (it never EOFs because the parent never
	// closes the supervisor's stdin). WaitDelay forces stdio pipes shut
	// shortly after child exit so Wait returns.
	cmd.WaitDelay = 1 * time.Second

	var childStdin io.WriteCloser
	var childStdout, childStderr io.ReadCloser

	if spec.Stdin == "pipe" {
		childStdin, err = cmd.StdinPipe()
		if err != nil {
			emitErr(w, protocol.ErrChildSpawnFailed, "stdin pipe: "+err.Error())
			return 7
		}
	}
	if spec.Stdout == "pipe" {
		childStdout, err = cmd.StdoutPipe()
		if err != nil {
			emitErr(w, protocol.ErrChildSpawnFailed, "stdout pipe: "+err.Error())
			return 7
		}
	}
	if spec.Stderr == "pipe" {
		childStderr, err = cmd.StderrPipe()
		if err != nil {
			emitErr(w, protocol.ErrChildSpawnFailed, "stderr pipe: "+err.Error())
			return 7
		}
	}

	startTime := time.Now()
	if err := cmd.Start(); err != nil {
		emitErr(w, protocol.ErrChildSpawnFailed, err.Error())
		return 7
	}
	childPid := cmd.Process.Pid

	if err := winjob.AssignProcess(jobHandle, uint32(childPid)); err != nil {
		_ = cmd.Process.Kill()
		emitErr(w, protocol.ErrAssignJobFailed, err.Error())
		_, _ = cmd.Process.Wait()
		return 8
	}

	emitFrame(w, protocol.ReadyFrame{
		Type:          "ready",
		SupervisorPid: os.Getpid(),
		ChildPid:      childPid,
		JobName:       spec.JobName,
	})

	var streamWg sync.WaitGroup
	if childStdout != nil {
		streamWg.Add(1)
		go func() {
			defer streamWg.Done()
			_, _ = io.Copy(os.Stdout, childStdout)
		}()
	}
	if childStderr != nil {
		streamWg.Add(1)
		go func() {
			defer streamWg.Done()
			_, _ = io.Copy(os.Stderr, childStderr)
		}()
	}
	if childStdin != nil {
		go func() {
			_, _ = io.Copy(childStdin, os.Stdin)
			// Closing child stdin when parent stdin EOFs lets a well-behaved
			// child detect that input is done, without affecting graceful stop
			// semantics (graceful close happens via control command instead).
		}()
	}

	pipeClosed := make(chan struct{})
	cmdCh := make(chan protocol.Command, 8)
	go func() {
		defer close(pipeClosed)
		scanner := bufio.NewScanner(pipe)
		scanner.Buffer(make([]byte, 64*1024), 1<<20)
		for scanner.Scan() {
			line := scanner.Bytes()
			if len(line) == 0 {
				continue
			}
			var c protocol.Command
			if err := json.Unmarshal(line, &c); err != nil {
				emitErr(w, "INVALID_COMMAND", err.Error())
				continue
			}
			cmdCh <- c
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt)

	exitCh := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(exitCh)
	}()

loop:
	for {
		select {
		case c := <-cmdCh:
			switch c.Type {
			case protocol.CmdCloseStdin:
				if childStdin != nil {
					_ = childStdin.Close()
				}
			case protocol.CmdStop:
				if c.Mode == protocol.StopModeGraceful {
					if childStdin != nil {
						_ = childStdin.Close()
					}
					deadline := time.Duration(c.DeadlineMs) * time.Millisecond
					if deadline <= 0 {
						deadline = time.Duration(spec.GracefulStopMs) * time.Millisecond
					}
					select {
					case <-exitCh:
					case <-time.After(deadline):
						closeJob()
					}
				} else {
					closeJob()
				}
			default:
				emitErr(w, protocol.ErrUnsupportedCommand, "unknown command type: "+c.Type)
			}
		case <-pipeClosed:
			closeJob()
			break loop
		case <-sigCh:
			closeJob()
			break loop
		case <-exitCh:
			break loop
		}
	}

	<-exitCh
	streamWg.Wait()

	var code *int
	if cmd.ProcessState != nil {
		c := cmd.ProcessState.ExitCode()
		code = &c
	}
	durationMs := time.Since(startTime).Milliseconds()

	// pipeClosed may already be closed; emitFrame on a broken pipe is a no-op.
	select {
	case <-pipeClosed:
	default:
		emitFrame(w, protocol.ChildExitFrame{
			Type:       "child_exit",
			Code:       code,
			Signal:     nil,
			DurationMs: durationMs,
		})
	}

	if code != nil {
		return *code
	}
	return 0
}

func readSpec(p string) (*protocol.SpawnSpec, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		return nil, err
	}
	var s protocol.SpawnSpec
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

func envSlice(env map[string]string) []string {
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

type pipeWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func newPipeWriter(w io.Writer) *pipeWriter {
	return &pipeWriter{w: w}
}

func (p *pipeWriter) write(line []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, err := p.w.Write(line); err != nil {
		return err
	}
	_, err := p.w.Write([]byte{'\n'})
	return err
}

func emitFrame(w *pipeWriter, frame interface{}) {
	data, err := json.Marshal(frame)
	if err != nil {
		return
	}
	_ = w.write(data)
}

func emitErr(w *pipeWriter, code, msg string) {
	emitFrame(w, protocol.ErrorFrame{
		Type:      "error",
		Code:      code,
		Message:   msg,
		Retryable: false,
	})
}
