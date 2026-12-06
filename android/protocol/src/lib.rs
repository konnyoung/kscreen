use jni::objects::{JClass, JString};
use jni::sys::jstring;
use jni::JNIEnv;
use serde_json::{json, Value};

fn room_code(input: &str) -> String {
    let code = input
        .trim()
        .split_once("room=")
        .map_or(input, |(_, tail)| tail.split(['&', '#']).next().unwrap_or(""));
    let raw: String = code
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
        .take(32)
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    if raw.len() == 9 && !raw.contains('_') {
        format!("{}-{}-{}", &raw[0..3], &raw[3..6], &raw[6..9])
    } else {
        raw
    }
}

fn state(data: &Value) -> Value {
    let watching: Vec<&str> = data["w"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|id| id.starts_with("p_"))
        .take(32)
        .collect();
    json!({
        "s": data["s"].as_bool().unwrap_or(false),
        "a": data["a"].as_bool().unwrap_or(false),
        "m": data["m"].as_bool().unwrap_or(true),
        "d": data["d"].as_bool().unwrap_or(false),
        "c": data["c"].as_bool().unwrap_or(false),
        "w": watching
    })
}

fn protocol(operation: &str, fields: Value) -> Value {
    let text = |key: &str| fields[key].as_str().unwrap_or_default();
    let room = room_code(text("roomId"));
    let peer = text("peerId");
    match operation {
        "roomCode" => json!(room),
        "join" => json!({
            "roomId": room, "peerId": peer,
            "device": "mobile", "sfu": true, "hybrid": true,
            "password": text("password"), "fresh": fields["fresh"],
            "maxPeers": fields["maxPeers"]
        }),
        "state" => state(&fields),
        "signal" => json!({
            "roomId": room, "fromPeerId": peer, "toPeerId": text("toPeerId"),
            "type": text("type"), "payload": fields["payload"]
        }),
        "order" => {
            let mut result = Vec::new();
            if let Some(signals) = fields["signals"].as_array() {
                for signal in signals {
                    let sender = signal["fromPeerId"].as_str().unwrap_or_default();
                    let payload = &signal["payload"];
                    let kind = signal["type"].as_str().unwrap_or_default();
                    // Secondary connections: only the screen sound ("sa", ScreenAudio.kt) is ours;
                    // other lanes (the old "files" TURN link) never reach the app.
                    let foreign_lane = payload["lane"].is_string() && payload["lane"].as_str() != Some("sa");
                    if sender == peer || !sender.starts_with("p_") || foreign_lane
                        || !matches!(kind, "offer" | "answer" | "candidate" | "bye" | "redial")
                        || payload["connId"].as_str().is_none()
                    {
                        continue;
                    }
                    result.push(signal.clone());
                }
            }
            json!(result)
        }
        _ => Value::Null,
    }
}

#[no_mangle]
pub extern "system" fn Java_br_com_kennyy_kscreen_nativeclient_Protocol_nativeCommand(
    mut env: JNIEnv,
    _class: JClass,
    operation: JString,
    payload: JString,
) -> jstring {
    let output = (|| {
        let operation: String = env.get_string(&operation).ok()?.into();
        let payload: String = env.get_string(&payload).ok()?.into();
        let fields = serde_json::from_str(&payload).ok()?;
        Some(protocol(&operation, fields).to_string())
    })();
    env.new_string(output.as_deref().unwrap_or("null"))
        .map(JString::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_invites_and_codes() {
        assert_eq!(room_code("https://example.test/?room=AbCDeFGhi#invite"), "abc-def-ghi");
        assert_eq!(room_code("MinhaSala"), "min-has-ala");
        assert_eq!(room_code("kscreen"), "kscreen");
    }

    #[test]
    fn drop_legacy_file_lane_without_reordering_signals() {
        let result = protocol("order", json!({"peerId":"p_self", "signals":[
            {"fromPeerId":"p_other","type":"offer","payload":{"connId":"main"}},
            {"fromPeerId":"p_other","type":"offer","payload":{"connId":"files","lane":"files"}},
            {"fromPeerId":"p_other","type":"candidate","payload":{"connId":"main"}}
        ]}));
        assert_eq!(result.as_array().unwrap().len(), 2);
        assert_eq!(result[1]["type"], "candidate");
    }

    #[test]
    fn keep_screen_sound_lane() {
        let result = protocol("order", json!({"peerId":"p_self", "signals":[
            {"fromPeerId":"p_other","type":"answer","payload":{"connId":"sa_1","lane":"sa"}},
            {"fromPeerId":"p_other","type":"candidate","payload":{"connId":"t","lane":"test"}}
        ]}));
        assert_eq!(result.as_array().unwrap().len(), 1);
        assert_eq!(result[0]["payload"]["lane"], "sa");
    }
}
