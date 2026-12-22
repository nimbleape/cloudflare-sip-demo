/** Header pictures for the weather message. Meta fetches them from this Worker. */
import clear from "./weather-images/clear.jpg";
import clearNight from "./weather-images/clear-night.jpg";
import cloudy from "./weather-images/cloudy.jpg";
import cloudyNight from "./weather-images/cloudy-night.jpg";
import fog from "./weather-images/fog.jpg";
import rain from "./weather-images/rain.jpg";
import snow from "./weather-images/snow.jpg";
import storm from "./weather-images/storm.jpg";

export const WEATHER_IMAGES: Record<string, ArrayBuffer> = {
  "clear": clear,
  "clear-night": clearNight,
  "cloudy": cloudy,
  "cloudy-night": cloudyNight,
  "fog": fog,
  "rain": rain,
  "snow": snow,
  "storm": storm,
};
