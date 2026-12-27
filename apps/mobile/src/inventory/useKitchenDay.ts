import { kitchenDay } from "@groceries/domain";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

export function useKitchenDay() {
  const [day, setDay] = useState(() => kitchenDay());
  useEffect(() => {
    const update = () => setDay(kitchenDay());
    const timer = setInterval(update, 60_000);
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") update();
    });
    return () => {
      clearInterval(timer);
      subscription?.remove();
    };
  }, []);
  return day;
}
