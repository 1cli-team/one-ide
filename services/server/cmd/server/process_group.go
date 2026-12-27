//go:build !windows

package main

import "os/exec"

func startGroup(cmd *exec.Cmd) (func() error, error) {
	isolate(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	pid := cmd.Process.Pid
	return func() error {
		defer killGroup(pid)
		return cmd.Wait()
	}, nil
}
