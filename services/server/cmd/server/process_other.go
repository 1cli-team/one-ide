//go:build !unix && !windows

package main

import (
	"os"
	"os/exec"
)

func isolate(cmd *exec.Cmd) {}

func interruptGroup(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	return cmd.Process.Signal(os.Interrupt)
}

func killGroup(pid int) {}
