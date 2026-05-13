//go:build windows

// Package winjob is a minimal Win32 Job Object wrapper used by the supervisor.
// See docs/13-platform-spec.md §4.1.1.
package winjob

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// CreateJob creates a named Job Object configured with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. All processes assigned to it are
// terminated when the returned handle is closed (or when the supervisor
// process itself exits, since Job handles are auto-closed on process death).
func CreateJob(name string) (windows.Handle, error) {
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return 0, fmt.Errorf("encode job name: %w", err)
	}
	h, err := windows.CreateJobObject(nil, namePtr)
	if err != nil {
		return 0, fmt.Errorf("CreateJobObjectW: %w", err)
	}

	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(
		h,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	)
	if err != nil {
		_ = windows.CloseHandle(h)
		return 0, fmt.Errorf("SetInformationJobObject(KILL_ON_JOB_CLOSE): %w", err)
	}
	return h, nil
}

// AssignProcess pins the process identified by pid to the given Job Object.
// Once assigned, that process and every descendant it creates will be
// terminated when the job handle closes.
func AssignProcess(jobHandle windows.Handle, pid uint32) error {
	procHandle, err := windows.OpenProcess(
		windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE,
		false,
		pid,
	)
	if err != nil {
		return fmt.Errorf("OpenProcess(%d): %w", pid, err)
	}
	defer windows.CloseHandle(procHandle)

	if err := windows.AssignProcessToJobObject(jobHandle, procHandle); err != nil {
		return fmt.Errorf("AssignProcessToJobObject: %w", err)
	}
	return nil
}

// Close releases a Job Object handle. This triggers kill-on-job-close for
// every process still assigned to it.
func Close(handle windows.Handle) error {
	return windows.CloseHandle(handle)
}
