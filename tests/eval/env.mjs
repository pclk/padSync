/** What launchd gives the installed bridge: none of this shell's own agent or API settings. */
export const cleanEnv = () => Object.fromEntries(["HOME", "USER", "LOGNAME", "PATH", "SHELL", "LANG"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
