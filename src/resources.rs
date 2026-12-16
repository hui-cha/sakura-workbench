use crate::opencode::Client;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tokio::{sync::watch, time};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resources {
    cpu: f32,
    used_memory: u64,
    total_memory: u64,
    opencode: Option<ProcessUsage>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessUsage {
    pid: usize,
    cpu: Option<f32>,
    resident_memory: u64,
}

pub async fn sample(client: Client, sender: watch::Sender<Option<Resources>>) {
    let mut system = System::new();
    let mut previous_pid = None;
    system.refresh_cpu_usage();
    let mut tick = time::interval(Duration::from_secs(3));
    tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    tick.tick().await;
    loop {
        tick.tick().await;
        let pid = client
            .get::<Value>("/api/info")
            .await
            .ok()
            .and_then(|info| {
                // Only attribute a PID when OpenCode advertises a local address.
                let local = info["urls"]
                    .as_array()?
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|url| {
                        url.starts_with("http://127.0.0.1:")
                            || url.starts_with("http://localhost:")
                            || url.starts_with("http://[::1]:")
                    });
                local
                    .then(|| info["pid"].as_u64())
                    .flatten()
                    .and_then(|pid| usize::try_from(pid).ok())
                    .map(Pid::from)
            });
        system.refresh_cpu_usage();
        system.refresh_memory();
        let opencode = pid.and_then(|pid| {
            system.refresh_processes_specifics(
                ProcessesToUpdate::Some(&[pid]),
                true,
                ProcessRefreshKind::nothing().with_cpu().with_memory(),
            );
            let process = system.process(pid)?;
            let name = process.name().to_string_lossy();
            if !name.to_ascii_lowercase().contains("opencode") {
                return None;
            }
            Some(ProcessUsage {
                pid: pid.as_u32() as usize,
                cpu: (previous_pid == Some(pid)).then(|| process.cpu_usage()),
                resident_memory: process.memory(),
            })
        });
        previous_pid = pid;
        sender.send_replace(Some(Resources {
            cpu: system.global_cpu_usage(),
            used_memory: system.used_memory(),
            total_memory: system.total_memory(),
            opencode,
        }));
    }
}
